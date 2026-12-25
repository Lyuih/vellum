// Book-grade Canvas typesetter & deterministic pagination engine for reflowable novels (EPUB / TXT / MD).
// Features CJK + Latin smart line breaking, Kinsoku punctuation rules (避头尾), justified body alignment,
// traditional 2-em Chinese first-line indents, chapter openings, running headers, folio page numbers,
// inline illustrations, and exact `{ ch, off }` anchors for position-preserving live reflow.

import type { NovelFontKey, NovelTypo, OutlineItem } from '../types';

export interface TypoFontSpec {
  key: NovelFontKey;
  label: string;
  zhLabel: string;
  stack: string;
}

export const TYPO_FONTS: Record<NovelFontKey, TypoFontSpec> = {
  serif: {
    key: 'serif',
    label: 'Serif',
    zhLabel: '宋体',
    stack: '"Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", "STSong", "SimSun", Georgia, serif',
  },
  kaiti: {
    key: 'kaiti',
    label: 'Kaiti',
    zhLabel: '楷体',
    stack: '"KaiTi", "Kaiti SC", "STKaiti", "FangSong", Georgia, serif',
  },
  sans: {
    key: 'sans',
    label: 'Sans',
    zhLabel: '黑体',
    stack: '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif',
  },
};

export const TYPO_FONT_ORDER: NovelFontKey[] = ['serif', 'kaiti', 'sans'];
export const TYPO_DEFAULTS: NovelTypo = { font: 'serif', size: 1.0, leading: 1.66, margin: 1.0 };

const LS_TYPO_KEY = 'vellum.novel.typo.v1';

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

export function normalizeNovelTypo(t?: Partial<NovelTypo> | null): NovelTypo {
  const s = t ?? {};
  return {
    font: s.font && s.font in TYPO_FONTS ? s.font : TYPO_DEFAULTS.font,
    size: clamp(Number.isFinite(s.size) ? (s.size as number) : TYPO_DEFAULTS.size, 0.78, 1.42),
    leading: clamp(Number.isFinite(s.leading) ? (s.leading as number) : TYPO_DEFAULTS.leading, 1.4, 1.95),
    margin: clamp(Number.isFinite(s.margin) ? (s.margin as number) : TYPO_DEFAULTS.margin, 0.78, 1.32),
  };
}

export function loadSavedNovelTypo(): NovelTypo {
  try {
    return normalizeNovelTypo(JSON.parse(localStorage.getItem(LS_TYPO_KEY) || 'null'));
  } catch {
    return { ...TYPO_DEFAULTS };
  }
}

export function saveNovelTypo(t: NovelTypo) {
  try {
    localStorage.setItem(LS_TYPO_KEY, JSON.stringify(normalizeNovelTypo(t)));
  } catch {
    // ignore storage errors
  }
}

export interface TextRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
}

export type ChapterBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'para'; runs: TextRun[]; quote?: boolean; align?: 'center' | 'right' | null; list?: boolean }
  | { type: 'image'; path: string }
  | { type: 'hr' };

export interface NovelChapter {
  href: string;
  title: string;
  blocks: ChapterBlock[];
  anchors: Map<string, number>; // element id -> block index
}

export interface NovelTocSeed {
  title: string;
  href?: string;
  fragment?: string;
  chapterIdx?: number;
  depth?: number;
}

export interface TextAnchor {
  ch: number;
  off: number;
}

interface PositionedItem {
  text: string;
  x: number;
  w: number;
  font: string;
  space?: boolean;
}

interface TypesetLine {
  x0: number;
  x1: number;
  y: number;
  base: number;
  h: number;
  pitch: number;
  items: PositionedItem[];
  heading?: number;
  quote?: boolean;
}

interface TypesetImage {
  path: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

type TypesetRule =
  | { type: 'ornament'; x: number; y: number; w: number }
  | { type: 'hr'; x: number; y: number; size: number; stack: string }
  | { type: 'quoteBar'; x: number; y: number; h: number };

export interface TypesetPage {
  num: number;
  chIdx: number;
  chTitle: string;
  opener: boolean;
  startAnchor: TextAnchor;
  lines: TypesetLine[];
  images: TypesetImage[];
  rules: TypesetRule[];
}

export interface NovelLayout {
  pages: TypesetPage[];
  outline: OutlineItem[];
  W: number;
  H: number;
  bookTitle: string;
  typo: NovelTypo;
  stack: string;
  top: number;
  bottom: number;
  mx: number;
}

// ------------------------------------------------------------------ width measurement cache
const NO_START = /^[，。、；：！？）》】」』”’…—·.,;:!?)\]}>%‰℃]+$/;
const NO_END = /^[（《【「『“‘(\[{<]+$/;
const CJK_CHAR = /[\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;

let measureCtx: CanvasRenderingContext2D | null = null;
let lastFont = '';
const widthCache = new Map<string, number>();

function getMeasureCtx(): CanvasRenderingContext2D {
  if (!measureCtx) {
    const c = document.createElement('canvas');
    c.width = 1;
    c.height = 1;
    measureCtx = c.getContext('2d')!;
  }
  return measureCtx;
}

function measureWidth(font: string, text: string): number {
  if (!text) return 0;
  const key = text.length <= 24 ? `${font}\0${text}` : null;
  if (key && widthCache.has(key)) return widthCache.get(key)!;
  const ctx = getMeasureCtx();
  if (lastFont !== font) {
    ctx.font = font;
    lastFont = font;
  }
  const w = ctx.measureText(text).width;
  if (key) {
    if (widthCache.size > 18000) widthCache.clear();
    widthCache.set(key, w);
  }
  return w;
}

function fontSpec(stack: string, px: number, opts?: { bold?: boolean; italic?: boolean }): string {
  return `${opts?.italic ? 'italic ' : ''}${opts?.bold ? '600 ' : '400 '}${px.toFixed(1)}px ${stack}`;
}

interface Token {
  text: string;
  font: string;
  w: number;
  off: number;
  len: number;
  space?: boolean;
  br?: boolean;
}

function tokenizeRuns(runs: TextRun[], stack: string, fontSize: number): { tokens: Token[]; totalLen: number } {
  const raw: Token[] = [];
  let off = 0;
  for (const r of runs) {
    const font = fontSpec(stack, fontSize, r);
    const s = r.text || '';
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\n') {
        raw.push({ text: '\n', font, w: 0, br: true, off: off + i, len: 1 });
        i++;
        continue;
      }
      if (ch === ' ' || ch === '\u00a0') {
        let j = i + 1;
        while (j < s.length && (s[j] === ' ' || s[j] === '\u00a0')) j++;
        raw.push({ text: ' ', font, w: 0, space: true, off: off + i, len: j - i });
        i = j;
        continue;
      }
      if (CJK_CHAR.test(ch)) {
        raw.push({ text: ch, font, w: 0, off: off + i, len: 1 });
        i++;
        continue;
      }
      let j = i + 1;
      while (j < s.length) {
        const c = s[j];
        if (c === '\n' || c === ' ' || c === '\u00a0' || CJK_CHAR.test(c)) break;
        if (c === '-' || c === '—') {
          j++;
          break;
        }
        j++;
      }
      raw.push({ text: s.slice(i, j), font, w: 0, off: off + i, len: j - i });
      i = j;
    }
    off += s.length;
  }

  // Kinsoku punctuation binding (避头尾禁则)
  const tokens: Token[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i];
    if (t.br || t.space) {
      tokens.push(t);
      continue;
    }
    if (NO_START.test(t.text) && tokens.length > 0) {
      const prev = tokens[tokens.length - 1];
      if (!prev.br && !prev.space && prev.font === t.font) {
        prev.text += t.text;
        prev.len += t.len;
        continue;
      }
    }
    if (NO_END.test(t.text) && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (!next.br && !next.space && next.font === t.font) {
        next.text = t.text + next.text;
        next.off = t.off;
        next.len += t.len;
        continue;
      }
    }
    tokens.push(t);
  }

  for (const t of tokens) {
    t.w = t.br ? 0 : measureWidth(t.font, t.text);
  }
  return { tokens, totalLen: off };
}

interface WrappedLine {
  x0: number;
  x1: number;
  items: PositionedItem[];
  off: number;
}

function wrapTokens(
  tokens: Token[],
  maxW: number,
  firstIndent: number,
  align: 'center' | 'right' | null | undefined,
  fontSize: number,
): WrappedLine[] {
  const lines: WrappedLine[] = [];
  let line: Token[] = [];
  let lineW = 0;
  let indent = firstIndent;

  const commit = (isLast: boolean) => {
    while (line.length > 0 && line[line.length - 1].space) {
      lineW -= line.pop()!.w;
    }
    if (!line.length) return;
    const avail = maxW - indent;
    const leftover = avail - lineW;
    const doJustify = !isLast && !align && line.length > 1 && leftover > 0.5 && leftover < avail * 0.36;

    let x = indent;
    if (align === 'center') x = Math.max(0, (maxW - lineW) / 2);
    else if (align === 'right') x = Math.max(0, maxW - lineW);

    let extraPerSpace = 0;
    let extraPerGap = 0;
    if (doJustify) {
      const spaces = line.filter((t) => t.space).length;
      if (spaces > 0 && leftover / spaces <= fontSize * 0.9) extraPerSpace = leftover / spaces;
      else extraPerGap = leftover / (line.length - 1);
    }

    const items: PositionedItem[] = [];
    const xStart = x;
    const firstOff = line[0].off;
    for (let i = 0; i < line.length; i++) {
      const t = line[i];
      const w = t.w + (t.space ? extraPerSpace : 0);
      if (t.space) {
        if (items.length && extraPerSpace === 0 && extraPerGap === 0 && items[items.length - 1].font === t.font) {
          items[items.length - 1].text += ' ';
          items[items.length - 1].w += w;
        } else {
          items.push({ text: ' ', x, w, font: t.font, space: true });
        }
      } else {
        const prev = items[items.length - 1];
        if (prev && !prev.space && extraPerGap === 0 && prev.font === t.font && Math.abs(prev.x + prev.w - x) < 0.05) {
          prev.text += t.text;
          prev.w += t.w;
        } else {
          items.push({ text: t.text, x, w: t.w, font: t.font });
        }
      }
      x += w + (i < line.length - 1 ? extraPerGap : 0);
    }
    lines.push({ x0: xStart, x1: x, items, off: firstOff });
    line = [];
    lineW = 0;
    indent = 0;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.br) {
      commit(true);
      continue;
    }
    if (t.space && !line.length) continue;
    const avail = maxW - indent;
    if (line.length && lineW + t.w > avail + 0.5) {
      commit(false);
      if (t.space) continue;
    }
    if (!line.length && t.w > avail && t.text.length > 1) {
      let piece = '';
      let pw = 0;
      let pieceOff = t.off;
      for (let c = 0; c < t.text.length; c++) {
        const ch = t.text[c];
        const cw = measureWidth(t.font, ch);
        if (piece && pw + cw > avail) {
          line.push({ text: piece, font: t.font, w: pw, off: pieceOff, len: piece.length });
          lineW = pw;
          commit(false);
          piece = ch;
          pw = cw;
          pieceOff = t.off + c;
        } else {
          piece += ch;
          pw += cw;
        }
      }
      if (piece) {
        line.push({ text: piece, font: t.font, w: pw, off: pieceOff, len: piece.length });
        lineW = pw;
      }
      continue;
    }
    line.push(t);
    lineW += t.w;
  }
  commit(true);
  return lines;
}

export const BASE_W = 1000;

export function paginateChapters(
  chapters: NovelChapter[],
  opts: {
    bookTitle?: string;
    aspect?: number;
    typo?: Partial<NovelTypo>;
    toc?: NovelTocSeed[];
    imageAspects?: Map<string, number>;
  } = {},
): NovelLayout {
  const T = normalizeNovelTypo(opts.typo);
  const stack = TYPO_FONTS[T.font].stack;
  const W = BASE_W;
  const H = Math.round(W / clamp(opts.aspect || 0.68, 0.5, 1.1));
  const bookTitle = opts.bookTitle || '';

  const mx = Math.round(104 * T.margin);
  const top = Math.round(112 * T.margin);
  const bottom = Math.round(122 * T.margin);
  const colW = W - 2 * mx;
  const maxY = H - bottom;

  const fontSize = 30.5 * T.size;
  const lineH = fontSize * T.leading;
  const paraGap = Math.round(fontSize * 0.36);

  const pages: TypesetPage[] = [];
  const blockPages = new Map<number, Map<number, number>>();
  let curPage: TypesetPage | null = null;
  let y = top;

  const newPage = (chIdx: number, chTitle: string, off: number, opener = false): TypesetPage => {
    curPage = {
      num: pages.length + 1,
      chIdx,
      chTitle,
      opener,
      startAnchor: { ch: chIdx, off },
      lines: [],
      images: [],
      rules: [],
    };
    pages.push(curPage);
    y = top;
    return curPage;
  };

  for (let chIdx = 0; chIdx < chapters.length; chIdx++) {
    const ch = chapters[chIdx];
    const bMap = new Map<number, number>();
    blockPages.set(chIdx, bMap);
    let chOff = 0;
    let afterBreak = true;

    const firstIsHeading = ch.blocks.length > 0 && ch.blocks[0].type === 'heading' && ch.blocks[0].level <= 2;
    curPage = newPage(chIdx, ch.title, 0, firstIsHeading);
    if (firstIsHeading) y = Math.round(top + (maxY - top) * 0.12);

    for (let bIdx = 0; bIdx < ch.blocks.length; bIdx++) {
      const b = ch.blocks[bIdx];

      if (b.type === 'hr') {
        const need = lineH * 1.6;
        if (y + need > maxY && curPage.lines.length) curPage = newPage(chIdx, ch.title, chOff, false);
        bMap.set(bIdx, curPage.num);
        curPage.rules.push({ type: 'hr', x: W / 2, y: y + lineH * 0.85, size: fontSize * 0.78, stack });
        y += need;
        afterBreak = true;
        continue;
      }

      if (b.type === 'image') {
        const imgAspect = opts.imageAspects?.get(b.path) || 1.25;
        const maxImgW = colW * 0.94;
        const maxImgH = (maxY - top) * 0.76;
        let iw = maxImgW;
        let ih = iw / Math.max(0.25, imgAspect);
        if (ih > maxImgH) {
          ih = maxImgH;
          iw = ih * imgAspect;
        }
        const pad = fontSize * 0.7;
        if (y + ih + pad > maxY && (curPage.lines.length || curPage.images.length)) {
          curPage = newPage(chIdx, ch.title, chOff, false);
        }
        bMap.set(bIdx, curPage.num);
        const drawY =
          curPage.lines.length === 0 && curPage.images.length === 0
            ? top + Math.max(0, (maxY - top - ih) * 0.35)
            : y + pad * 0.4;
        curPage.images.push({ path: b.path, x: (W - iw) / 2, y: drawY, w: iw, h: ih });
        y = drawY + ih + pad;
        afterBreak = true;
        continue;
      }

      if (b.type === 'heading') {
        const scale = b.level === 1 ? 1.46 : b.level === 2 ? 1.24 : 1.1;
        const hSize = fontSize * scale;
        const hLead = hSize * 1.36;
        const { tokens, totalLen } = tokenizeRuns([{ text: b.text, bold: true }], stack, hSize);
        const wrapped = wrapTokens(tokens, colW, 0, b.level <= 2 ? 'center' : null, hSize);
        const need = wrapped.length * hLead + hSize * 0.9;
        if (y > top + lineH && y + need + lineH * 2 > maxY) {
          curPage = newPage(chIdx, ch.title, chOff, b.level === 1);
          if (b.level === 1) y = Math.round(top + (maxY - top) * 0.12);
        } else if (curPage.lines.length) {
          y += fontSize * 0.85;
        }
        bMap.set(bIdx, curPage.num);
        for (const wl of wrapped) {
          curPage.lines.push({
            x0: mx + wl.x0,
            x1: mx + wl.x1,
            y,
            base: y + hSize * 0.84,
            h: hSize,
            pitch: hLead,
            items: wl.items.map((it) => ({ ...it, x: mx + it.x })),
            heading: b.level,
          });
          y += hLead;
        }
        if (b.level <= 2) {
          curPage.rules.push({ type: 'ornament', x: W / 2, y: y + hSize * 0.25, w: 68 });
          y += hSize * 0.85;
        } else {
          y += hSize * 0.35;
        }
        chOff += totalLen + 1;
        afterBreak = true;
        continue;
      }

      // Paragraph (body / blockquote / list item)
      const qIndent = b.quote ? fontSize * 1.4 : b.list ? fontSize * 1.1 : 0;
      const pSize = b.quote ? fontSize * 0.94 : fontSize;
      const pLead = pSize * T.leading;
      const plainStr = b.runs.map((r) => r.text).join('');
      const cjk = CJK_CHAR.test(plainStr);
      const pRuns = b.quote ? b.runs.map((r) => ({ ...r, italic: r.italic ?? !CJK_CHAR.test(r.text) })) : b.runs;
      const firstIndent = b.align || b.quote || b.list ? 0 : cjk ? pSize * 2 : afterBreak ? 0 : pSize * 1.5;

      const { tokens, totalLen } = tokenizeRuns(pRuns, stack, pSize);
      const wrapped = wrapTokens(tokens, colW - qIndent, firstIndent, b.align, pSize);
      if (!wrapped.length) continue;

      if (b.quote && curPage.lines.length) y += paraGap;
      let recorded = false;
      for (let li = 0; li < wrapped.length; li++) {
        if (y + pSize * 1.05 > maxY && (curPage.lines.length || curPage.images.length)) {
          curPage = newPage(chIdx, ch.title, chOff + wrapped[li].off, false);
        }
        if (!recorded) {
          bMap.set(bIdx, curPage.num);
          recorded = true;
        }
        const wl = wrapped[li];
        const xOff = mx + qIndent;
        curPage.lines.push({
          x0: xOff + wl.x0,
          x1: xOff + wl.x1,
          y,
          base: y + pSize * 0.84,
          h: pSize,
          pitch: pLead,
          items: wl.items.map((it) => ({ ...it, x: xOff + it.x })),
          ...(b.quote ? { quote: true } : {}),
        });
        if (b.quote) {
          curPage.rules.push({ type: 'quoteBar', x: mx + fontSize * 0.55, y: y + pSize * 0.08, h: pLead * 0.92 });
        }
        y += pLead;
      }
      y += b.quote ? paraGap * 1.5 : paraGap;
      chOff += totalLen + 1;
      afterBreak = !!b.quote;
    }
  }

  if (!pages.length) newPage(0, bookTitle, 0, true);

  // Build final TOC mapped to exact 1-based paginated page numbers
  const chByHref = new Map<string, number>();
  chapters.forEach((ch, idx) => {
    if (ch.href) chByHref.set(ch.href, idx);
  });
  const firstPageOfChapter = new Map<number, number>();
  for (const p of pages) {
    if (!firstPageOfChapter.has(p.chIdx)) firstPageOfChapter.set(p.chIdx, p.num);
  }

  const outline: OutlineItem[] = [];
  if (opts.toc && opts.toc.length > 0) {
    for (const item of opts.toc) {
      let page: number | null = null;
      if (item.chapterIdx != null) {
        page = firstPageOfChapter.get(item.chapterIdx) ?? null;
      } else if (item.href && chByHref.has(item.href)) {
        const ci = chByHref.get(item.href)!;
        const ch = chapters[ci];
        if (item.fragment && ch.anchors.has(item.fragment)) {
          const bi = ch.anchors.get(item.fragment)!;
          page = blockPages.get(ci)?.get(bi) ?? firstPageOfChapter.get(ci) ?? null;
        } else {
          page = firstPageOfChapter.get(ci) ?? null;
        }
      }
      if (item.title && page) {
        outline.push({ title: item.title, page, depth: item.depth || 0 });
      }
    }
  }
  if (outline.length === 0) {
    chapters.forEach((ch, idx) => {
      const pg = firstPageOfChapter.get(idx);
      if (ch.title && pg) outline.push({ title: ch.title, page: pg, depth: 0 });
    });
  }

  return { pages, outline: outline.slice(0, 400), W, H, bookTitle, typo: T, stack, top, bottom, mx };
}

export async function renderTypesetPage(
  layout: NovelLayout,
  pageNum: number,
  boxW: number,
  boxH: number,
  loadImage?: (path: string) => Promise<ImageBitmap | null>,
): Promise<HTMLCanvasElement> {
  const page = layout.pages[pageNum - 1];
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(boxW));
  canvas.height = Math.max(1, Math.round(boxH));
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (!page) return canvas;

  const scale = Math.min(canvas.width / layout.W, canvas.height / layout.H);
  const ox = (canvas.width - layout.W * scale) / 2;
  const oy = (canvas.height - layout.H * scale) / 2;

  ctx.save();
  ctx.translate(ox, oy);
  ctx.scale(scale, scale);

  if (page.images.length > 0 && loadImage) {
    for (const im of page.images) {
      try {
        const bmp = await loadImage(im.path);
        if (bmp) {
          const s = Math.min(im.w / Math.max(1, bmp.width), im.h / Math.max(1, bmp.height));
          const dw = bmp.width * s;
          const dh = bmp.height * s;
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(bmp, im.x + (im.w - dw) / 2, im.y + (im.h - dh) / 2, dw, dh);
        }
      } catch {
        // ignore missing inline image
      }
    }
  }

  for (const r of page.rules) {
    if (r.type === 'ornament') {
      ctx.strokeStyle = 'rgba(30, 28, 24, 0.28)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(r.x - r.w / 2, r.y);
      ctx.lineTo(r.x + r.w / 2, r.y);
      ctx.stroke();
    } else if (r.type === 'hr') {
      ctx.fillStyle = 'rgba(30, 28, 24, 0.45)';
      ctx.font = `400 ${r.size.toFixed(1)}px ${r.stack}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText('✦   ✦   ✦', r.x, r.y);
    } else if (r.type === 'quoteBar') {
      ctx.fillStyle = 'rgba(30, 28, 24, 0.22)';
      ctx.fillRect(r.x, r.y, 2.5, r.h);
    }
  }

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  let curFont = '';
  for (const line of page.lines) {
    ctx.fillStyle = line.quote ? '#3a3732' : '#1b1a18';
    for (const it of line.items) {
      if (it.space) continue;
      if (curFont !== it.font) {
        ctx.font = it.font;
        curFont = it.font;
      }
      ctx.fillText(it.text, it.x, line.base);
    }
  }

  const hasProse = page.lines.length > 0;
  if (!page.opener && hasProse) {
    const header = pageNum % 2 === 0 ? layout.bookTitle : page.chTitle || layout.bookTitle;
    if (header) {
      ctx.fillStyle = 'rgba(34, 32, 28, 0.42)';
      ctx.font = `400 18px ${layout.stack}`;
      ctx.textAlign = 'center';
      ctx.fillText(header.length > 40 ? `${header.slice(0, 39)}…` : header, layout.W / 2, Math.max(46, layout.top * 0.56));
    }
  }
  if (hasProse || page.images.length === 0) {
    ctx.fillStyle = 'rgba(34, 32, 28, 0.46)';
    ctx.font = `400 19px ${layout.stack}`;
    ctx.textAlign = 'center';
    ctx.fillText(String(pageNum), layout.W / 2, layout.H - Math.max(38, layout.bottom * 0.46));
  }

  ctx.restore();
  return canvas;
}

export function pageForAnchor(layout: NovelLayout, anchor?: TextAnchor | null): number {
  if (!anchor || !layout.pages.length) return 1;
  let best = 1;
  for (const p of layout.pages) {
    const a = p.startAnchor;
    if (a.ch < anchor.ch || (a.ch === anchor.ch && a.off <= anchor.off)) best = p.num;
    else break;
  }
  return best;
}
