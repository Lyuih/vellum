// Offline PDF.js document loader, PDF-comic classifier, double-page spread planner,
// cover extractor, and serialized high-resolution page renderer for Vellum.

import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { BookRecord, ComicSource, OutlineItem, PdfMetaSyncPayload } from '../types';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

function buildPdfDocOpts() {
  const baseUrl = typeof window !== 'undefined' ? new URL('/pdfjs/', window.location.href).href : '/pdfjs/';
  return {
    cMapUrl: `${baseUrl}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${baseUrl}standard_fonts/`,
    iccUrl: `${baseUrl}iccs/`,
    wasmUrl: `${baseUrl}wasm/`,
    isEvalSupported: false,
    disableAutoFetch: true,
    disableStream: true,
    rangeChunkSize: 131072,
    enableXfa: false,
    verbosity: pdfjsLib.VerbosityLevel.ERRORS,
  };
}

/** True when a PDF book still has a placeholder scan and needs PDF.js analysis + cover extraction. */
export function needsPdfAnalysis(book: BookRecord): boolean {
  return book.format === 'pdf' && !book.fingerprint.startsWith('pdf-v2:');
}

/**
 * Open a PDF document via Range-capable URL streaming first (instant on huge manga PDFs),
 * automatically falling back to full binary fetch if the runtime blocks worker Range requests.
 */
export async function openPdfDocument(url: string): Promise<PDFDocumentProxy> {
  const opts = buildPdfDocOpts();
  try {
    const task = pdfjsLib.getDocument({ url, ...opts });
    return await task.promise;
  } catch (rangeErr) {
    // Fallback: fetch bytes on main thread and pass ArrayBuffer directly to PDF.js
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`PDF fetch failed (${res.status}): ${String(rangeErr)}`);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const task = pdfjsLib.getDocument({ data: buf, ...opts });
    return await task.promise;
  }
}

// Serialized render queue keeps WebView2 memory flat even during rapid multi-leaf turns.
class PdfRenderQueue {
  private tail: Promise<unknown> = Promise.resolve();

  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

const renderQueue = new PdfRenderQueue();

/**
 * Extend the page's natural paper margin color across minor letterbox strips so scanned PDF pages
 * whose trim ratio varies slightly never display stark white bars.
 */
function extendPaperMargin(canvas: HTMLCanvasElement, from: number, size: number, across: boolean) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  const long = across ? H : W;
  const n = Math.max(2, Math.round(long / 44));
  const strip = document.createElement('canvas');
  strip.width = across ? 1 : n;
  strip.height = across ? n : 1;
  const sctx = strip.getContext('2d', { willReadFrequently: true });
  if (!sctx) return;
  sctx.imageSmoothingQuality = 'high';
  ctx.imageSmoothingQuality = 'high';
  const deep = Math.max(3, Math.round((across ? W : H) * 0.012));

  for (const far of [false, true]) {
    const gap = far ? (across ? W : H) - (from + size) : from;
    if (gap < 2) continue;
    const at = Math.round(far ? from + size - deep - 2 : from + 2);
    const cut = document.createElement('canvas');
    cut.width = across ? deep : W;
    cut.height = across ? H : deep;
    const cctx = cut.getContext('2d');
    if (!cctx) continue;
    cctx.drawImage(canvas, across ? -at : 0, across ? 0 : -at);
    sctx.drawImage(cut, 0, 0, strip.width, strip.height);
    cut.width = cut.height = 1;

    const im = sctx.getImageData(0, 0, strip.width, strip.height);
    const lum = (i: number) => im.data[i * 4] + im.data[i * 4 + 1] + im.data[i * 4 + 2];
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => lum(b) - lum(a));
    const usual = order[Math.floor(n * 0.35)] ?? 0;
    for (let i = 0; i < n; i++) {
      if (lum(i) < 0.86 * lum(usual)) {
        im.data[i * 4] = im.data[usual * 4];
        im.data[i * 4 + 1] = im.data[usual * 4 + 1];
        im.data[i * 4 + 2] = im.data[usual * 4 + 2];
      }
    }
    sctx.putImageData(im, 0, 0);
    const span = Math.ceil(gap) + 1;
    if (across) ctx.drawImage(strip, 0, 0, 1, n, far ? W - span : 0, 0, span, H);
    else ctx.drawImage(strip, 0, 0, n, 1, 0, far ? H - span : 0, W, span);
  }
}

/**
 * Render a single PDF page (1-based `pdfPageNum`) onto a `boxW x boxH` canvas,
 * seamlessly supporting `'left'` / `'right'` spine-aligned half-crops for wide double-page PDF manga spreads!
 */
export function renderPdfPageToCanvas(
  doc: PDFDocumentProxy,
  pdfPageNum: number,
  crop: 'full' | 'left' | 'right',
  boxW: number,
  boxH: number,
): Promise<HTMLCanvasElement> {
  return renderQueue.enqueue(async () => {
    const safePage = Math.max(1, Math.min(doc.numPages, pdfPageNum));
    const page = await doc.getPage(safePage);
    try {
      const vp1 = page.getViewport({ scale: 1 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(boxW);
      canvas.height = Math.round(boxH);
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      let scale: number;
      let ox: number;
      let oy: number;
      let contentFromX = 0;
      let contentSizeX = canvas.width;
      let contentFromY = 0;
      let contentSizeY = canvas.height;

      if (crop === 'left' || crop === 'right') {
        const halfW = vp1.width / 2;
        scale = Math.min(canvas.width / Math.max(1, halfW), canvas.height / Math.max(1, vp1.height));
        const vp = page.getViewport({ scale });
        const scaledHalfW = vp.width / 2;
        oy = Math.round((canvas.height - vp.height) / 2);
        // Align double-page spread seam flush against the center spine gutter!
        ox = crop === 'left' ? Math.round(canvas.width - scaledHalfW) : Math.round(-scaledHalfW);
        contentFromX = crop === 'left' ? Math.max(0, ox) : 0;
        contentSizeX = Math.min(canvas.width, Math.round(scaledHalfW));
        contentFromY = Math.max(0, oy);
        contentSizeY = Math.min(canvas.height, Math.round(vp.height));

        await page.render({
          canvas,
          viewport: vp,
          transform: [1, 0, 0, 1, ox, oy],
          intent: 'display',
          background: '#ffffff',
        }).promise;
      } else {
        scale = Math.min(canvas.width / Math.max(1, vp1.width), canvas.height / Math.max(1, vp1.height));
        const vp = page.getViewport({ scale });
        ox = Math.round((canvas.width - vp.width) / 2);
        oy = Math.round((canvas.height - vp.height) / 2);
        contentFromX = Math.max(0, ox);
        contentSizeX = Math.min(canvas.width, Math.round(vp.width));
        contentFromY = Math.max(0, oy);
        contentSizeY = Math.min(canvas.height, Math.round(vp.height));

        await page.render({
          canvas,
          viewport: vp,
          transform: [1, 0, 0, 1, ox, oy],
          intent: 'display',
          background: '#ffffff',
        }).promise;
      }

      if (canvas.width - contentSizeX >= 3) extendPaperMargin(canvas, contentFromX, contentSizeX, true);
      if (canvas.height - contentSizeY >= 3) extendPaperMargin(canvas, contentFromY, contentSizeY, false);

      return canvas;
    } finally {
      page.cleanup();
    }
  });
}

function analyzeCanvasPalette(canvas: HTMLCanvasElement): { hex: string; isColor: boolean } {
  const s = 48;
  const c = document.createElement('canvas');
  c.width = s;
  c.height = s;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(canvas, 0, 0, s, s);
  const px = ctx.getImageData(0, 0, s, s).data;

  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let wSum = 0;
  let colorful = 0;
  const total = s * s;

  for (let i = 0; i < total; i++) {
    const r = px[i * 4] / 255;
    const g = px[i * 4 + 1] / 255;
    const b = px[i * 4 + 2] / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) * 0.5;
    const d = max - min;
    const sat = d < 1e-6 ? 0 : d / (1 - Math.abs(2 * l - 1));
    if (sat > 0.22 && l > 0.08 && l < 0.94) colorful++;
    if (l < 0.92) {
      const wt = 0.25 + sat * 1.4;
      rSum += r * wt;
      gSum += g * wt;
      bSum += b * wt;
      wSum += wt;
    }
  }

  let hex = '#354552';
  if (wSum > 0) {
    const rr = Math.max(32, Math.min(200, Math.round((rSum / wSum) * 255)));
    const gg = Math.max(32, Math.min(200, Math.round((gSum / wSum) * 255)));
    const bb = Math.max(32, Math.min(200, Math.round((bSum / wSum) * 255)));
    hex = `#${rr.toString(16).padStart(2, '0')}${gg.toString(16).padStart(2, '0')}${bb.toString(16).padStart(2, '0')}`;
  }
  return { hex, isColor: colorful / total > 0.1 };
}

async function canvasToJpegBytes(canvas: HTMLCanvasElement, quality = 0.88): Promise<number[]> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', quality));
  if (!blob) return [];
  const buf = new Uint8Array(await blob.arrayBuffer());
  return Array.from(buf);
}

function cleanPdfTitle(raw: string, fallbackFileName: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  const junk =
    !cleaned ||
    cleaned.length < 2 ||
    /\.(pdf|docx?|pptx?|xlsx?|indd|psd|jpg|jpeg|png|webp|cbz|zip|rar|txt|html?)$/i.test(cleaned) ||
    /^(microsoft word|untitled|document\d*|adobe\s|scanner|scan\d*|image\d*|presentation\d*)/i.test(cleaned);
  if (!junk) return cleaned;
  return (
    fallbackFileName
      .replace(/\.pdf$/i, '')
      .replace(/_/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Untitled'
  );
}

async function extractPdfOutline(
  doc: PDFDocumentProxy,
  firstVirtualPageOfSrc: Map<number, number>,
): Promise<OutlineItem[]> {
  try {
    const raw = await doc.getOutline();
    if (!raw || !raw.length) return [];
    const out: OutlineItem[] = [];
    const walk = async (items: typeof raw, depth: number) => {
      for (const it of items) {
        if (out.length >= 300) return;
        let pdfIdx: number | null = null;
        try {
          let dest: unknown = it.dest;
          if (typeof dest === 'string') dest = await doc.getDestination(dest);
          if (Array.isArray(dest) && dest[0] != null) {
            pdfIdx = typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0]);
          }
        } catch {
          // ignore unresolvable outline destination
        }
        const title = (it.title || '').replace(/\s+/g, ' ').trim();
        if (title && pdfIdx !== null && pdfIdx >= 0) {
          const vPage = firstVirtualPageOfSrc.get(pdfIdx) ?? pdfIdx + 1;
          out.push({ title, page: vPage, depth });
        }
        if (it.items && it.items.length > 0 && depth < 3) {
          await walk(it.items, depth + 1);
        }
      }
    };
    await walk(raw, 0);
    return out;
  } catch {
    return [];
  }
}

export interface AnalyzedPdfResult {
  meta: PdfMetaSyncPayload;
  coverJpeg: number[];
}

/**
 * Inspect a managed PDF via PDF.js:
 *  - Measures exact page count & every page's viewport dimensions (detecting wide double-page spreads!)
 *  - Classifies scanned/image PDF comics vs text/vector PDF documents
 *  - Extracts clean title, author, and table-of-contents outline
 *  - Renders Page 1 to a crisp JPEG cover thumbnail + dominant spine color + interior color/B&W paper detection
 */
export async function analyzePdfBook(book: BookRecord, pdfUrl: string): Promise<AnalyzedPdfResult> {
  const doc = await openPdfDocument(pdfUrl);
  try {
    const numPages = Math.max(1, doc.numPages);

    // 1. Read PDF info metadata
    let metaTitle = '';
    let metaAuthor = '';
    try {
      const md = await doc.getMetadata();
      const info = (md?.info ?? {}) as Record<string, unknown>;
      if (typeof info.Title === 'string') metaTitle = info.Title;
      if (typeof info.Author === 'string') metaAuthor = info.Author;
      if (md?.metadata) {
        metaTitle = metaTitle || String(md.metadata.get('dc:title') || '');
        metaAuthor = metaAuthor || String(md.metadata.get('dc:creator') || '');
      }
    } catch {
      // ignore malformed metadata
    }
    const title = cleanPdfTitle(metaTitle, book.fileName || book.title);
    const author = metaAuthor.replace(/\s+/g, ' ').trim();

    // 2. Probe all page viewports in small batches (fast dictionary read, zero pixel rasterization)
    const rawDims: Array<{ w: number; h: number }> = new Array(numPages);
    const BATCH = 12;
    for (let start = 1; start <= numPages; start += BATCH) {
      const end = Math.min(numPages, start + BATCH - 1);
      const jobs: Promise<void>[] = [];
      for (let p = start; p <= end; p++) {
        jobs.push(
          doc.getPage(p).then((page) => {
            const vp = page.getViewport({ scale: 1 });
            rawDims[p - 1] = {
              w: Math.max(1, Math.round(vp.width)),
              h: Math.max(1, Math.round(vp.height)),
            };
          }),
        );
      }
      await Promise.all(jobs);
    }

    // Compute median portrait aspect & identify wide double-page spreads
    const portraits = rawDims
      .map((d) => d.w / Math.max(1, d.h))
      .filter((a) => a > 0.35 && a <= 1.15)
      .sort((a, b) => a - b);
    const singleAspect = portraits.length > 0 ? portraits[portraits.length >> 1] : 0.7;
    const clampedAspect = Math.max(0.5, Math.min(1.2, singleAspect));
    const wideThreshold = Math.max(1.15, singleAspect * 1.45);
    const coverWideThreshold = Math.max(1.25, singleAspect * 1.6);

    const sources: ComicSource[] = rawDims.map((d, idx) => {
      const a = d.w / Math.max(1, d.h);
      return {
        name: `pdf:${idx + 1}`,
        w: d.w,
        h: d.h,
        wide: idx > 0 && a > wideThreshold,
        coverWide: idx === 0 && a > coverWideThreshold,
      };
    });

    // 3. Classify Comic PDF (scanned/image pages) vs Text PDF (books/articles)
    const sampleFracs = numPages <= 4 ? [0, 0.33, 0.66, 1] : [0.15, 0.3, 0.45, 0.6, 0.75, 0.88];
    const samplePageNums = Array.from(
      new Set(sampleFracs.map((f) => Math.max(1, Math.min(numPages, Math.round(1 + f * (numPages - 1)))))),
    );
    let totalTextChars = 0;
    let imageHeavyCount = 0;
    const imgOps = new Set<number>([
      pdfjsLib.OPS.paintImageXObject,
      pdfjsLib.OPS.paintInlineImageXObject,
      pdfjsLib.OPS.paintImageMaskXObject,
      pdfjsLib.OPS.paintImageXObjectRepeat,
    ]);

    for (const pNum of samplePageNums) {
      const page = await doc.getPage(pNum);
      try {
        const tc = await page.getTextContent();
        let chars = 0;
        for (const item of tc.items) {
          if ('str' in item && item.str) {
            chars += item.str.replace(/\s+/g, '').length;
          }
        }
        totalTextChars += chars;
        const opList = await page.getOperatorList();
        const hasImg = opList.fnArray.some((op) => imgOps.has(op));
        if (hasImg) imageHeavyCount++;
      } catch {
        // treat unreadable text stream as image page
        imageHeavyCount++;
      } finally {
        page.cleanup();
      }
    }

    const avgChars = samplePageNums.length > 0 ? totalTextChars / samplePageNums.length : 0;
    const imageRatio = samplePageNums.length > 0 ? imageHeavyCount / samplePageNums.length : 0;
    const isComicPdf = avgChars < 80 || (avgChars < 220 && imageRatio >= 0.75 && clampedAspect <= 0.85);

    // Compute virtual page count & optimal double-page spread alignment (2 vs 3)
    const firstVirtualPageOfSrc = new Map<number, number>();
    let virtualPages = 0;
    const wideStarts: number[] = [];
    for (let i = 0; i < sources.length; i++) {
      const s = sources[i];
      const firstPage = virtualPages + 1;
      firstVirtualPageOfSrc.set(i, firstPage);
      if (i === 0 && s.coverWide) {
        virtualPages += 1;
      } else if (s.wide) {
        wideStarts.push(firstPage);
        virtualPages += 2;
      } else {
        virtualPages += 1;
      }
    }

    let spreadOffset = 1;
    if (virtualPages > 1) {
      if (wideStarts.length > 0) {
        const odd = wideStarts.filter((p) => p % 2 === 1).length;
        const even = wideStarts.length - odd;
        spreadOffset = even > odd ? 3 : 2;
      } else {
        spreadOffset = isComicPdf ? 2 : 1;
      }
    }

    // 4. Extract PDF outline mapped onto virtual page indices
    const outline = await extractPdfOutline(doc, firstVirtualPageOfSrc);

    // 5. Render Page 1 cover thumbnail (cropping front half if wraparound cover) & detect palette
    const rtl = isComicPdf ? true : false;
    const coverCrop: 'full' | 'left' | 'right' = sources[0]?.coverWide ? (rtl ? 'right' : 'left') : 'full';
    const coverH = 880;
    const coverW = Math.max(320, Math.min(640, Math.round(coverH * clampedAspect)));
    const coverCanvas = await renderPdfPageToCanvas(doc, 1, coverCrop, coverW, coverH);
    const { hex: coverColor } = analyzeCanvasPalette(coverCanvas);
    const coverJpeg = await canvasToJpegBytes(coverCanvas, 0.88);
    coverCanvas.width = coverCanvas.height = 1;

    // 6. Detect color vs monochrome interior pages for Comic PDFs (`coated` vs `news`)
    let paperType: BookRecord['paperType'] = isComicPdf ? 'news' : 'wove';
    if (isComicPdf && numPages >= 2) {
      let colorVotes = 0;
      let checked = 0;
      for (const f of [0.25, 0.5, 0.75]) {
        const pNum = Math.max(2, Math.min(numPages, Math.round(1 + f * (numPages - 1))));
        const thumb = await renderPdfPageToCanvas(doc, pNum, 'full', 200, Math.round(200 / clampedAspect));
        const { isColor } = analyzeCanvasPalette(thumb);
        thumb.width = thumb.height = 1;
        if (isColor) colorVotes++;
        checked++;
      }
      if (checked > 0 && colorVotes * 2 >= checked) {
        paperType = 'coated';
      }
    }

    const meta: PdfMetaSyncPayload = {
      kind: isComicPdf ? 'comic' : 'pdf',
      title,
      author,
      pageCount: Math.max(1, virtualPages),
      aspect: clampedAspect,
      rtl,
      spreadOffset,
      form: isComicPdf ? 'paperback' : 'hardcover',
      paperType,
      coverColor,
      hasCover: coverJpeg.length > 0,
      fingerprint: `pdf-v2:${numPages}:${book.sizeBytes}`,
      sources,
      outline,
    };

    return { meta, coverJpeg };
  } finally {
    await doc.loadingTask.destroy().catch(() => {});
  }
}

export async function closePdfDocument(doc: PDFDocumentProxy | null): Promise<void> {
  if (!doc) return;
  try {
    await doc.loadingTask.destroy();
  } catch {
    // already destroyed
  }
}
