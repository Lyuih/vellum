// Novel document parser & pagination adapter supporting EPUB (2 & 3), TXT (UTF-8 / UTF-16 / GB18030), and Markdown (.md).

import type { EpubNovelBundle, NovelTypo, OutlineItem } from '../types';
import {
  loadSavedNovelTypo,
  normalizeNovelTypo,
  pageForAnchor,
  paginateChapters,
  renderTypesetPage,
  type ChapterBlock,
  type NovelChapter,
  type NovelLayout,
  type NovelTocSeed,
  type TextAnchor,
  type TextRun,
} from './novelTypeset';

const XLINK_NS = 'http://www.w3.org/1999/xlink';
const BLOCK_TAGS = new Set([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'li',
  'pre',
  'figcaption',
  'dt',
  'dd',
]);
const HEADING_RE = /^h([1-6])$/;
const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'head', 'title', 'nav', 'aside']);

function resolveRelPath(baseDir: string, href: string): string {
  if (!href) return '';
  const clean = href.split('#')[0].split('?')[0];
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // keep raw
  }
  const base = baseDir ? baseDir.replace(/\\/g, '/').split('/').filter(Boolean) : [];
  const parts = decoded.replace(/\\/g, '/').split('/');
  const out = decoded.startsWith('/') ? [] : [...base];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

function dirOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(0, i) : '';
}

function parseHtmlDoc(html: string): Document {
  const parser = new DOMParser();
  const xml = parser.parseFromString(html, 'application/xml');
  if (!xml.querySelector('parsererror')) return xml;
  return parser.parseFromString(html, 'text/html');
}

function byLocal(root: Document | Element, localName: string): Element[] {
  const out: Element[] = [];
  const low = localName.toLowerCase();
  const list = root.getElementsByTagName('*');
  for (let i = 0; i < list.length; i++) {
    const el = list[i];
    if ((el.localName || el.tagName || '').toLowerCase() === low) out.push(el);
  }
  return out;
}

function visibleTextLength(doc: Document): number {
  const body = byLocal(doc, 'body')[0] || doc.documentElement;
  if (!body) return 0;
  const clone = body.cloneNode(true) as Element;
  for (const tag of ['script', 'style', 'title']) {
    for (const el of byLocal(clone, tag)) el.remove();
  }
  return (clone.textContent || '').replace(/\s+/g, '').length;
}

/** Parse Rust-extracted EPUB spine XHTML documents into clean structured `NovelChapter[]`. */
export function parseEpubNovelChapters(bundle: EpubNovelBundle): {
  chapters: NovelChapter[];
  toc: NovelTocSeed[];
  imageAspects: Map<string, number>;
} {
  const tocTitleByHref = new Map<string, string>();
  for (const item of bundle.toc) {
    if (item.href && !tocTitleByHref.has(item.href)) tocTitleByHref.set(item.href, item.title);
  }

  // Case-insensitive lookup for image paths present in the EPUB archive
  const imgLookup = new Map<string, string>();
  const imageAspects = new Map<string, number>();
  for (const [k, dims] of Object.entries(bundle.imageDims)) {
    imgLookup.set(k.toLowerCase(), k);
    if (dims[0] > 0 && dims[1] > 0) imageAspects.set(k, dims[0] / dims[1]);
  }
  const resolveImage = (docDir: string, rawSrc: string | null): string | null => {
    if (!rawSrc || rawSrc.startsWith('data:')) return null;
    const rel = resolveRelPath(docDir, rawSrc);
    return imgLookup.get(rel.toLowerCase()) ?? rel;
  };

  const chapters: NovelChapter[] = [];
  const coverLow = bundle.coverPath ? bundle.coverPath.toLowerCase() : null;

  for (let sIdx = 0; sIdx < bundle.spineDocs.length; sIdx++) {
    const item = bundle.spineDocs[sIdx];
    const doc = parseHtmlDoc(item.html);
    const docDir = dirOf(item.path);
    const body = byLocal(doc, 'body')[0] || doc.documentElement;
    if (!body) continue;

    // Skip cover-only wrapper page at spine[0] because the book cover is already rendered on the outside
    if (sIdx === 0 && coverLow) {
      const chars = visibleTextLength(doc);
      if (chars < 24) {
        const imgs = [
          ...byLocal(doc, 'img').map((el) => resolveImage(docDir, el.getAttribute('src'))),
          ...byLocal(doc, 'image').map((el) =>
            resolveImage(docDir, el.getAttribute('href') || el.getAttribute('xlink:href') || el.getAttributeNS?.(XLINK_NS, 'href')),
          ),
        ].filter(Boolean) as string[];
        if (imgs.length === 1 && imgs[0].toLowerCase() === coverLow) continue;
      }
    }

    const blocks: ChapterBlock[] = [];
    const anchors = new Map<string, number>();
    const pendingIds: string[] = [];
    const markAnchor = (id: string) => {
      if (id) pendingIds.push(id);
    };
    const pushBlock = (b: ChapterBlock) => {
      const idx = blocks.length;
      while (pendingIds.length) {
        const id = pendingIds.shift()!;
        if (!anchors.has(id)) anchors.set(id, idx);
      }
      blocks.push(b);
    };

    type RawRun = { text?: string; bold?: boolean; italic?: boolean; image?: string };

    const collectRuns = (node: Node, state: { bold: boolean; italic: boolean }, out: RawRun[]) => {
      if (node.nodeType === 3) {
        const raw = node.nodeValue || '';
        const text = raw.replace(/[\r\n\t]+/g, ' ');
        if (text) out.push({ text, ...(state.bold ? { bold: true } : {}), ...(state.italic ? { italic: true } : {}) });
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as Element;
      const tag = (el.localName || el.tagName || '').toLowerCase();
      if (SKIP_TAGS.has(tag)) return;
      if (el.id) markAnchor(el.id);
      if (tag === 'br') {
        out.push({ text: '\n' });
        return;
      }
      if (tag === 'img' || tag === 'image') {
        const src =
          tag === 'img'
            ? el.getAttribute('src')
            : el.getAttribute('href') || el.getAttribute('xlink:href') || el.getAttributeNS?.(XLINK_NS, 'href');
        const p = resolveImage(docDir, src);
        if (p) out.push({ image: p });
        return;
      }
      if (tag === 'ruby') {
        for (let i = 0; i < el.childNodes.length; i++) {
          const c = el.childNodes[i];
          const ct = c.nodeType === 1 ? ((c as Element).localName || (c as Element).tagName || '').toLowerCase() : '';
          if (ct === 'rt' || ct === 'rp') continue;
          collectRuns(c, state, out);
        }
        return;
      }
      const next = {
        bold: state.bold || tag === 'b' || tag === 'strong',
        italic: state.italic || tag === 'i' || tag === 'em' || tag === 'cite',
      };
      for (let i = 0; i < el.childNodes.length; i++) {
        collectRuns(el.childNodes[i], next, out);
      }
    };

    const flushInlineRuns = (
      rawRuns: RawRun[],
      opts: { quote?: boolean; align?: 'center' | 'right' | null; list?: boolean } = {},
    ) => {
      let cur: TextRun[] = [];
      const emitPara = () => {
        if (!cur.length) return;
        const merged: TextRun[] = [];
        for (const r of cur) {
          if (r.text === '\n') {
            if (merged.length) merged.push(r);
            continue;
          }
          const t = r.text.replace(/ {2,}/g, ' ');
          if (!t) continue;
          const prev = merged[merged.length - 1];
          if (prev && prev.text !== '\n' && !!prev.bold === !!r.bold && !!prev.italic === !!r.italic) {
            prev.text += t;
          } else {
            merged.push({ text: t, ...(r.bold ? { bold: true } : {}), ...(r.italic ? { italic: true } : {}) });
          }
        }
        while (merged.length && !merged[0].text.trim()) merged.shift();
        while (merged.length && !merged[merged.length - 1].text.trim()) merged.pop();
        if (!merged.length) {
          cur = [];
          return;
        }
        merged[0] = { ...merged[0], text: merged[0].text.replace(/^[ \u00a0\u3000]+/, '') };
        const last = merged.length - 1;
        merged[last] = { ...merged[last], text: merged[last].text.replace(/[ \u00a0]+$/, '') };
        const full = merged.map((r) => r.text).join('').trim();
        if (full) pushBlock({ type: 'para', runs: merged, ...opts });
        cur = [];
      };
      for (const r of rawRuns) {
        if (r.image) {
          emitPara();
          pushBlock({ type: 'image', path: r.image });
        } else if (r.text !== undefined) {
          cur.push({ text: r.text, bold: r.bold, italic: r.italic });
        }
      }
      emitPara();
    };

    const hasBlockChild = (el: Element): boolean => {
      for (let i = 0; i < el.children.length; i++) {
        const t = (el.children[i].localName || el.children[i].tagName || '').toLowerCase();
        if (
          BLOCK_TAGS.has(t) ||
          t === 'section' ||
          t === 'article' ||
          t === 'header' ||
          t === 'ul' ||
          t === 'ol' ||
          t === 'figure' ||
          t === 'table' ||
          t === 'hr'
        ) {
          return true;
        }
      }
      return false;
    };

    const walk = (el: Element, inQuote = false) => {
      const tag = (el.localName || el.tagName || '').toLowerCase();
      if (SKIP_TAGS.has(tag)) return;
      if (el.id) markAnchor(el.id);

      if (tag === 'hr') {
        pushBlock({ type: 'hr' });
        return;
      }
      if (tag === 'img' || tag === 'image') {
        const src =
          tag === 'img'
            ? el.getAttribute('src')
            : el.getAttribute('href') || el.getAttribute('xlink:href') || el.getAttributeNS?.(XLINK_NS, 'href');
        const p = resolveImage(docDir, src);
        if (p) pushBlock({ type: 'image', path: p });
        return;
      }
      if (tag === 'svg') {
        for (const im of byLocal(el, 'image')) {
          const href = im.getAttribute('href') || im.getAttribute('xlink:href') || im.getAttributeNS?.(XLINK_NS, 'href');
          const p = resolveImage(docDir, href);
          if (p) pushBlock({ type: 'image', path: p });
        }
        return;
      }
      const hm = HEADING_RE.exec(tag);
      if (hm) {
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt) pushBlock({ type: 'heading', level: Math.min(3, Number(hm[1])), text: txt });
        return;
      }
      if (tag === 'blockquote') {
        if (hasBlockChild(el)) {
          for (let i = 0; i < el.children.length; i++) walk(el.children[i], true);
        } else {
          const runs: RawRun[] = [];
          collectRuns(el, { bold: false, italic: false }, runs);
          flushInlineRuns(runs, { quote: true });
        }
        return;
      }
      if (
        tag === 'p' ||
        tag === 'li' ||
        tag === 'figcaption' ||
        tag === 'dt' ||
        tag === 'dd' ||
        tag === 'pre' ||
        (tag === 'div' && !hasBlockChild(el))
      ) {
        const runs: RawRun[] = [];
        collectRuns(el, { bold: false, italic: false }, runs);
        const cls = `${el.getAttribute('class') || ''} ${el.getAttribute('style') || ''}`.toLowerCase();
        const align: 'center' | 'right' | null = /center/.test(cls) ? 'center' : /right/.test(cls) ? 'right' : null;
        flushInlineRuns(runs, {
          ...(inQuote ? { quote: true } : {}),
          ...(align ? { align } : {}),
          ...(tag === 'li' ? { list: true } : {}),
        });
        return;
      }

      let loose: RawRun[] = [];
      const flushLoose = () => {
        if (loose.length) {
          flushInlineRuns(loose, inQuote ? { quote: true } : {});
          loose = [];
        }
      };
      for (let i = 0; i < el.childNodes.length; i++) {
        const c = el.childNodes[i];
        if (c.nodeType === 3) {
          if ((c.nodeValue || '').trim()) collectRuns(c, { bold: false, italic: false }, loose);
        } else if (c.nodeType === 1) {
          const ce = c as Element;
          const ct = (ce.localName || ce.tagName || '').toLowerCase();
          if (SKIP_TAGS.has(ct)) continue;
          if (
            ct === 'span' ||
            ct === 'a' ||
            ct === 'em' ||
            ct === 'i' ||
            ct === 'b' ||
            ct === 'strong' ||
            ct === 'small' ||
            ct === 'sup' ||
            ct === 'sub' ||
            ct === 'br'
          ) {
            collectRuns(ce, { bold: false, italic: false }, loose);
          } else {
            flushLoose();
            walk(ce, inQuote);
          }
        }
      }
      flushLoose();
    };

    walk(body, false);
    if (!blocks.length) continue;

    const firstH = blocks.find((b) => b.type === 'heading');
    const chTitle = tocTitleByHref.get(item.path) || (firstH && firstH.type === 'heading' ? firstH.text : '') || '';
    chapters.push({ href: item.path, title: chTitle, blocks, anchors });
  }

  const toc: NovelTocSeed[] = bundle.toc.map((t) => ({
    title: t.title,
    href: t.href,
    fragment: t.fragment,
    depth: t.depth,
  }));

  return { chapters, toc, imageAspects };
}

/** Decode TXT / Markdown bytes with automatic BOM + UTF-8 + GB18030 (Chinese Windows TXT) detection! */
export function decodeNovelBytes(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}

const CHAPTER_LINE_RE =
  /^\s*(第\s*[零〇一二三四五六七八九十百千万两0-9]+\s*[章节回卷部篇集幕节话](?:[\s：:·\-—].{0,42})?|(?:序章|序幕|楔子|前言|引子|尾声|终章|后记|番外(?:\s*[一二三四五六七八九十0-9]+)?)(?:[\s：:·\-—].{0,36})?|(?:chapter|part|book|prologue|epilogue|interlude)\s*(?:[0-9ivxlcdm]+)?(?:[\s:.\-—].{0,48})?)\s*$/i;

function parseMarkdownInline(text: string): TextRun[] {
  const runs: TextRun[] = [];
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) runs.push({ text: text.slice(last, m.index) });
    const tok = m[0];
    if (tok.startsWith('**')) runs.push({ text: tok.slice(2, -2), bold: true });
    else if (tok.startsWith('*')) runs.push({ text: tok.slice(1, -1), italic: true });
    else runs.push({ text: tok.slice(1, -1) });
    last = m.index + tok.length;
  }
  if (last < text.length) runs.push({ text: text.slice(last) });
  return runs.length ? runs : [{ text }];
}

/** Parse plain TXT or Markdown (.md) novel text into structured chapters & TOC. */
export function parseTextNovelChapters(
  rawText: string,
  fallbackTitle: string,
  isMarkdown = false,
): { chapters: NovelChapter[]; toc: NovelTocSeed[] } {
  const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
  const chapters: NovelChapter[] = [];
  let cur: NovelChapter = { href: 'ch-0', title: '', blocks: [], anchors: new Map() };
  let paraLines: string[] = [];

  const flushPara = () => {
    if (!paraLines.length) return;
    const text = paraLines.join('').trim();
    paraLines = [];
    if (!text) return;
    cur.blocks.push({
      type: 'para',
      runs: isMarkdown ? parseMarkdownInline(text) : [{ text }],
    });
  };

  const startChapter = (heading: string, level = 1) => {
    flushPara();
    if (cur.blocks.length) chapters.push(cur);
    cur = {
      href: `ch-${chapters.length}`,
      title: heading,
      blocks: [{ type: 'heading', level, text: heading }],
      anchors: new Map(),
    };
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      flushPara();
      continue;
    }
    if (isMarkdown) {
      const mdH = /^(#{1,3})\s+(.+)$/.exec(trimmed);
      if (mdH) {
        const lvl = mdH[1].length;
        const hText = mdH[2].trim();
        if (lvl === 1) startChapter(hText, 1);
        else {
          flushPara();
          cur.blocks.push({ type: 'heading', level: lvl, text: hText });
          if (!cur.title) cur.title = hText;
        }
        continue;
      }
      if (trimmed.startsWith('> ')) {
        flushPara();
        cur.blocks.push({ type: 'para', runs: parseMarkdownInline(trimmed.slice(2).trim()), quote: true });
        continue;
      }
    }
    if (trimmed.length <= 56 && CHAPTER_LINE_RE.test(trimmed)) {
      startChapter(trimmed, 1);
      continue;
    }
    if (/^[-=*~—─•·*]{3,}\s*$/.test(trimmed)) {
      flushPara();
      cur.blocks.push({ type: 'hr' });
      continue;
    }
    if (paraLines.length) {
      const prev = paraLines[paraLines.length - 1];
      const cjkEnd = /[。！？…”』」》）.!?"\u4e00-\u9fff]$/.test(prev);
      if (cjkEnd || /^[\u3000\s]{2,}/.test(raw)) flushPara();
      else paraLines.push(' ');
    }
    paraLines.push(trimmed);
  }
  flushPara();
  if (cur.blocks.length) chapters.push(cur);

  if (!chapters.length) {
    chapters.push({
      href: 'ch-0',
      title: fallbackTitle,
      blocks: [{ type: 'para', runs: [{ text: fallbackTitle || '（空白内容）' }] }],
      anchors: new Map(),
    });
  }

  const toc: NovelTocSeed[] = chapters
    .map((ch, idx) => ({ title: ch.title, chapterIdx: idx, depth: 0 }))
    .filter((x) => !!x.title);
  return { chapters, toc };
}

const MAX_NOVEL_IMG_CACHE = 10;

export class NovelDocument {
  readonly chapters: NovelChapter[];
  readonly toc: NovelTocSeed[];
  readonly bookTitle: string;
  readonly imageAspects: Map<string, number>;
  private assetUrlFor?: (entryPath: string) => string;

  typo: NovelTypo;
  aspect: number;
  layout!: NovelLayout;

  private bitmaps = new Map<string, ImageBitmap | Promise<ImageBitmap | null>>();
  private lru: string[] = [];
  private destroyed = false;

  constructor(opts: {
    chapters: NovelChapter[];
    toc: NovelTocSeed[];
    bookTitle: string;
    aspect: number;
    typo?: Partial<NovelTypo>;
    imageAspects?: Map<string, number>;
    assetUrlFor?: (entryPath: string) => string;
  }) {
    this.chapters = opts.chapters;
    this.toc = opts.toc;
    this.bookTitle = opts.bookTitle;
    this.aspect = opts.aspect || 0.68;
    this.imageAspects = opts.imageAspects || new Map();
    this.assetUrlFor = opts.assetUrlFor;
    this.typo = normalizeNovelTypo(opts.typo ?? loadSavedNovelTypo());
    this.reflow(this.typo, this.aspect);
  }

  get numPages(): number {
    return this.layout.pages.length;
  }

  get outline(): OutlineItem[] {
    return this.layout.outline;
  }

  reflow(nextTypo: Partial<NovelTypo>, nextAspect = this.aspect): NovelLayout {
    this.typo = normalizeNovelTypo({ ...this.typo, ...nextTypo });
    this.aspect = nextAspect || 0.68;
    this.layout = paginateChapters(this.chapters, {
      bookTitle: this.bookTitle,
      aspect: this.aspect,
      typo: this.typo,
      toc: this.toc,
      imageAspects: this.imageAspects,
    });
    return this.layout;
  }

  anchorOfPage(pageNum: number): TextAnchor {
    const idx = Math.max(0, Math.min(this.layout.pages.length - 1, pageNum - 1));
    const p = this.layout.pages[idx];
    return p ? { ...p.startAnchor } : { ch: 0, off: 0 };
  }

  pageOfAnchor(anchor: TextAnchor): number {
    return pageForAnchor(this.layout, anchor);
  }

  private async loadImage(entryPath: string): Promise<ImageBitmap | null> {
    if (this.destroyed || !this.assetUrlFor) return null;
    if (this.bitmaps.has(entryPath)) {
      const i = this.lru.indexOf(entryPath);
      if (i >= 0) this.lru.splice(i, 1);
      this.lru.push(entryPath);
      return this.bitmaps.get(entryPath)!;
    }
    const url = this.assetUrlFor(entryPath);
    if (!url) return null;
    const promise = fetch(url)
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => (blob ? createImageBitmap(blob) : null))
      .then((bmp) => {
        if (!bmp || this.destroyed) {
          bmp?.close();
          this.bitmaps.delete(entryPath);
          return null;
        }
        this.bitmaps.set(entryPath, bmp);
        return bmp;
      })
      .catch(() => {
        this.bitmaps.delete(entryPath);
        return null;
      });
    this.bitmaps.set(entryPath, promise);
    this.lru.push(entryPath);
    while (this.lru.length > MAX_NOVEL_IMG_CACHE) {
      const old = this.lru.shift()!;
      const rec = this.bitmaps.get(old);
      this.bitmaps.delete(old);
      if (rec && 'close' in rec && typeof rec.close === 'function') rec.close();
      else if (rec instanceof Promise) void rec.then((b) => b?.close()).catch(() => {});
    }
    return promise;
  }

  renderPage(pageNum: number, boxW: number, boxH: number): Promise<HTMLCanvasElement> {
    return renderTypesetPage(this.layout, pageNum, boxW, boxH, (p) => this.loadImage(p));
  }

  destroy() {
    this.destroyed = true;
    for (const rec of this.bitmaps.values()) {
      if (rec && 'close' in rec && typeof rec.close === 'function') rec.close();
      else if (rec instanceof Promise) void rec.then((b) => b?.close()).catch(() => {});
    }
    this.bitmaps.clear();
    this.lru.length = 0;
  }
}
