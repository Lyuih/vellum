import type {
  BookOpenPayload,
  BookPrefsPatch,
  BookRecord,
  BookmarkRecord,
  ComicPageSpec,
  ImportReport,
  LibrarySnapshot,
  PdfMetaSyncPayload,
} from '../types';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const isWindows = typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent);

/** Stream raw cached cover JPEG from Rust `vellum://` protocol (no base64 IPC overhead). */
export function coverAssetUrl(bookId: string): string {
  if (!isTauriRuntime()) return demoCovers.get(bookId) || '';
  return isWindows ? `http://vellum.localhost/cover/${encodeURIComponent(bookId)}` : `vellum://localhost/cover/${encodeURIComponent(bookId)}`;
}

/** Stream raw full-res comic source image from Rust `vellum://` protocol. */
export function pageAssetUrl(bookId: string, srcIndex: number): string {
  if (!isTauriRuntime()) return demoPageUrl(bookId, srcIndex);
  return isWindows
    ? `http://vellum.localhost/page/${encodeURIComponent(bookId)}/${srcIndex}`
    : `vellum://localhost/page/${encodeURIComponent(bookId)}/${srcIndex}`;
}

/** Stream managed PDF bytes (with HTTP Range 206 support) from Rust `vellum://` protocol. */
export function pdfFileUrl(bookId: string): string {
  if (!isTauriRuntime()) return '';
  return isWindows
    ? `http://vellum.localhost/file/${encodeURIComponent(bookId)}`
    : `vellum://localhost/file/${encodeURIComponent(bookId)}`;
}

export async function syncPdfBookMeta(
  bookId: string,
  meta: PdfMetaSyncPayload,
  coverJpeg: number[],
): Promise<BookRecord> {
  if (!isTauriRuntime()) {
    const b = demoState.books.find((x) => x.id === bookId)!;
    return { ...b };
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<BookRecord>('sync_pdf_book_meta', {
    bookId,
    meta,
    coverJpeg: coverJpeg.length > 0 ? coverJpeg : null,
  });
}

export async function getLibrary(): Promise<LibrarySnapshot> {
  if (!isTauriRuntime()) return getDemoLibrary();
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<LibrarySnapshot>('get_library');
}

export async function importPaths(paths: string[]): Promise<{ snapshot: LibrarySnapshot; report: ImportReport }> {
  if (!isTauriRuntime() || !paths.length) {
    const snapshot = getDemoLibrary();
    return { snapshot, report: { added: 0, skipped: 0, failed: 0, total: snapshot.books.length } };
  }
  const { invoke } = await import('@tauri-apps/api/core');
  const [snapshot, report] = await invoke<[LibrarySnapshot, ImportReport]>('import_paths', { paths });
  return { snapshot, report };
}

export async function pickAndUploadFiles(): Promise<{ snapshot: LibrarySnapshot; report: ImportReport } | null> {
  if (!isTauriRuntime()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    multiple: true,
    title: '上传漫画或书籍文件到 Vellum 书库',
    filters: [{ name: 'Books & Comics', extensions: ['cbz', 'zip', 'epub', 'txt', 'md', 'pdf'] }],
  });
  if (!selected) return null;
  const paths = Array.isArray(selected) ? selected : [selected];
  if (!paths.length) return null;
  return importPaths(paths);
}

export async function pickAndUploadFolder(): Promise<{ snapshot: LibrarySnapshot; report: ImportReport } | null> {
  if (!isTauriRuntime()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    directory: true,
    multiple: true,
    title: '选择要导入 Vellum 书库的漫画图片文件夹',
  });
  if (!selected) return null;
  const paths = Array.isArray(selected) ? selected : [selected];
  if (!paths.length) return null;
  return importPaths(paths);
}

export async function subscribeDragDrop(handlers: {
  onHover: (hovering: boolean) => void;
  onDrop: (paths: string[]) => void;
}): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  const { getCurrentWebview } = await import('@tauri-apps/api/webview');
  return getCurrentWebview().onDragDropEvent((event) => {
    const p = event.payload;
    if (p.type === 'enter' || p.type === 'over') {
      handlers.onHover(true);
    } else if (p.type === 'drop') {
      handlers.onHover(false);
      if (p.paths && p.paths.length > 0) {
        handlers.onDrop(p.paths);
      }
    } else {
      handlers.onHover(false);
    }
  });
}

export async function removeBook(bookId: string): Promise<LibrarySnapshot> {
  if (!isTauriRuntime()) {
    demoState.books = demoState.books.filter((b) => b.id !== bookId);
    return getDemoLibrary();
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<LibrarySnapshot>('remove_book', { bookId });
}

export async function openBook(bookId: string): Promise<BookOpenPayload> {
  if (!isTauriRuntime()) return openDemoBook(bookId);
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<BookOpenPayload>('open_book', { bookId });
}

export async function updateBookProgress(bookId: string, spread: number): Promise<void> {
  if (!isTauriRuntime()) {
    const b = demoState.books.find((x) => x.id === bookId);
    if (b) {
      b.currentSpread = spread;
      b.openedAt = Date.now();
    }
    return;
  }
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('update_book_progress', { bookId, spread });
}

export async function updateBookPrefs(bookId: string, patch: BookPrefsPatch): Promise<BookRecord> {
  if (!isTauriRuntime()) {
    const b = demoState.books.find((x) => x.id === bookId)!;
    Object.assign(b, patch);
    return { ...b };
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<BookRecord>('update_book_prefs', { bookId, patch });
}

export async function toggleBookmark(bookId: string, spread: number, label: string): Promise<BookmarkRecord[]> {
  if (!isTauriRuntime()) {
    const list = demoBookmarks.get(bookId) || [];
    const idx = list.findIndex((x) => x.spread === spread);
    if (idx >= 0) list.splice(idx, 1);
    else list.push({ id: Date.now(), bookId, spread, label, createdAt: Date.now() });
    list.sort((a, b) => a.spread - b.spread);
    demoBookmarks.set(bookId, list);
    return [...list];
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<BookmarkRecord[]>('toggle_bookmark', { bookId, spread, label });
}

// =========================================================================
// Browser-only demo sandbox (used purely when previewing `pnpm dev` outside Tauri)
// =========================================================================
const demoCovers = new Map<string, string>();
const demoPages = new Map<string, string[]>();
const demoBookmarks = new Map<string, BookmarkRecord[]>();

function renderCanvasDataUrl(w: number, h: number, draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void): string {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  draw(c.getContext('2d')!, w, h);
  return c.toDataURL('image/png');
}

function initDemoAssets() {
  if (demoCovers.size > 0) return;
  demoCovers.set(
    'demo_manga_1',
    renderCanvasDataUrl(480, 680, (ctx, w, h) => {
      ctx.fillStyle = '#1f2942';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#c83e37';
      ctx.fillRect(0, 0, w, 128);
      ctx.fillStyle = '#f2c664';
      ctx.beginPath();
      ctx.arc(w / 2, h * 0.53, 145, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#141928';
      ctx.beginPath();
      ctx.arc(w / 2 + 26, h * 0.51, 118, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#faf5e8';
      ctx.font = '700 42px "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('星海剑谭 01', w / 2, 82);
      ctx.font = '600 22px system-ui, sans-serif';
      ctx.fillStyle = '#f2c664';
      ctx.fillText('VOL. 01 · SAMPLE TANKOBON', w / 2, h - 52);
    }),
  );

  const pages: string[] = [];
  pages.push(demoCovers.get('demo_manga_1')!);
  for (let i = 1; i <= 6; i++) {
    if (i === 3) {
      pages.push(
        renderCanvasDataUrl(1120, 800, (ctx, w, h) => {
          ctx.fillStyle = '#f5f4ef';
          ctx.fillRect(0, 0, w, h);
          ctx.strokeStyle = '#17171a';
          ctx.lineWidth = 8;
          ctx.strokeRect(24, 24, w - 48, h - 48);
          ctx.fillStyle = '#20222a';
          ctx.beginPath();
          ctx.arc(w / 2, h / 2, 240, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#ecebe4';
          ctx.beginPath();
          ctx.arc(w / 2, h / 2, 170, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#1c1d22';
          ctx.lineWidth = 3;
          for (let a = 0; a < 36; a++) {
            const rad = (a / 36) * Math.PI * 2;
            ctx.beginPath();
            ctx.moveTo(w / 2 + Math.cos(rad) * 255, h / 2 + Math.sin(rad) * 255);
            ctx.lineTo(w / 2 + Math.cos(rad) * 520, h / 2 + Math.sin(rad) * 520);
            ctx.stroke();
          }
          ctx.fillStyle = '#1a1a1d';
          ctx.font = '700 34px "Microsoft YaHei", sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText('PANORAMIC DOUBLE SPREAD', w / 2, h / 2 + 12);
          ctx.font = '600 22px system-ui, sans-serif';
          ctx.fillText('LEFT HALF', w * 0.25, 86);
          ctx.fillText('RIGHT HALF', w * 0.75, 86);
        }),
      );
    } else {
      pages.push(
        renderCanvasDataUrl(560, 800, (ctx, w, h) => {
          ctx.fillStyle = '#f6f5f0';
          ctx.fillRect(0, 0, w, h);
          ctx.strokeStyle = '#17171a';
          ctx.lineWidth = 5;
          ctx.strokeRect(32, 36, w - 64, 240);
          ctx.strokeRect(32, 294, (w - 82) * 0.56, 230);
          ctx.strokeRect(32 + (w - 82) * 0.56 + 18, 294, (w - 82) * 0.44, 230);
          ctx.strokeRect(32, 542, w - 64, 212);
          ctx.fillStyle = '#d8d7d0';
          ctx.fillRect(35, 39, w - 70, 120);
          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.ellipse(w * 0.72, 148, 72, 46, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#17171a';
          ctx.font = '700 26px "Microsoft YaHei", sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(`第 ${i} 话`, w * 0.72, 156);
          ctx.font = '600 22px system-ui, sans-serif';
          ctx.fillText(`PAGE ART #${i}`, w / 2, 656);
        }),
      );
    }
  }
  demoPages.set('demo_manga_1', pages);
}

const demoState: LibrarySnapshot = {
  books: [
    {
      id: 'demo_manga_1',
      path: 'library/demo_manga_1.cbz',
      fileName: '星海剑谭 01.cbz',
      kind: 'comic',
      format: 'cbz',
      title: '星海剑谭 01',
      author: '高桥健',
      series: '星海剑谭',
      pageCount: 8,
      aspect: 0.7,
      rtl: true,
      spreadOffset: 3,
      form: 'paperback',
      paperType: 'news',
      coverColor: '#1f2942',
      hasCover: true,
      currentSpread: 0,
      sizeBytes: 42_800_000,
      fingerprint: 'demo-manga-1',
      outline: [
        { title: '第一话 星门初启', page: 2, depth: 0 },
        { title: '第二话 跨页决战', page: 4, depth: 0 },
        { title: '第三话 余烬', page: 7, depth: 0 },
      ],
      addedAt: 1,
      openedAt: 0,
    },
    {
      id: 'demo_novel_1',
      path: 'library/demo_novel_1.epub',
      fileName: '银灯书肆录.epub',
      kind: 'novel',
      format: 'epub',
      title: '银灯书肆录',
      author: '林深',
      series: '',
      pageCount: 286,
      aspect: 0.68,
      rtl: false,
      spreadOffset: 1,
      form: 'hardcover',
      paperType: 'antique',
      coverColor: '#2c4c43',
      hasCover: false,
      currentSpread: 0,
      sizeBytes: 1_240_000,
      fingerprint: 'demo-novel-1',
      outline: [],
      addedAt: 2,
      openedAt: 0,
    },
    {
      id: 'demo_pdf_1',
      path: 'library/demo_pdf_1.pdf',
      fileName: 'Orbit Studies.pdf',
      kind: 'pdf',
      format: 'pdf',
      title: 'Orbit Studies',
      author: 'Studio Press',
      series: '',
      pageCount: 180,
      aspect: 0.74,
      rtl: false,
      spreadOffset: 1,
      form: 'hardcover',
      paperType: 'wove',
      coverColor: '#253959',
      hasCover: false,
      currentSpread: 0,
      sizeBytes: 14_500_000,
      fingerprint: 'demo-pdf-1',
      outline: [],
      addedAt: 3,
      openedAt: 0,
    },
  ],
};

function getDemoLibrary(): LibrarySnapshot {
  initDemoAssets();
  return {
    books: demoState.books.map((b) => ({ ...b })),
  };
}

function demoPageUrl(bookId: string, srcIndex: number): string {
  initDemoAssets();
  const list = demoPages.get(bookId);
  return (list && list[srcIndex]) || '';
}

function openDemoBook(bookId: string): BookOpenPayload {
  initDemoAssets();
  const book = demoState.books.find((b) => b.id === bookId) || demoState.books[0];
  const sources =
    book.id === 'demo_manga_1'
      ? [
          { name: '00_cover.png', w: 480, h: 680, wide: false },
          { name: '01.png', w: 560, h: 800, wide: false },
          { name: '02.png', w: 560, h: 800, wide: false },
          { name: '03_spread.png', w: 1120, h: 800, wide: true },
          { name: '04.png', w: 560, h: 800, wide: false },
          { name: '05.png', w: 560, h: 800, wide: false },
          { name: '06.png', w: 560, h: 800, wide: false },
        ]
      : [];
  const pages: ComicPageSpec[] = sources.flatMap((s, idx): ComicPageSpec[] => {
    if (!s.wide) return [{ src: idx, crop: 'full' }];
    return book.rtl
      ? [
          { src: idx, crop: 'right' },
          { src: idx, crop: 'left' },
        ]
      : [
          { src: idx, crop: 'left' },
          { src: idx, crop: 'right' },
        ];
  });
  return {
    book: { ...book },
    sources,
    pages,
    bookmarks: [...(demoBookmarks.get(bookId) || [])],
  };
}
