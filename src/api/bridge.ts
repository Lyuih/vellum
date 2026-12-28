import type {
  BookOpenPayload,
  BookPrefsPatch,
  BookRecord,
  BookmarkRecord,
  ComicPageSpec,
  EpubNovelBundle,
  ImportReport,
  LibrarySnapshot,
  OutlineItem,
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

/** Stream managed book bytes (PDF / TXT / MD / EPUB, with HTTP Range 206 support) from Rust `vellum://` protocol. */
export function pdfFileUrl(bookId: string): string {
  if (!isTauriRuntime()) return '';
  return isWindows
    ? `http://vellum.localhost/file/${encodeURIComponent(bookId)}`
    : `vellum://localhost/file/${encodeURIComponent(bookId)}`;
}

/** Stream an internal EPUB illustration asset directly from the managed archive. */
export function bookAssetUrl(bookId: string, entryPath: string): string {
  if (!isTauriRuntime()) return '';
  const encoded = entryPath
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
  return isWindows
    ? `http://vellum.localhost/asset/${encodeURIComponent(bookId)}/${encoded}`
    : `vellum://localhost/asset/${encodeURIComponent(bookId)}/${encoded}`;
}

export async function loadEpubNovel(bookId: string): Promise<EpubNovelBundle> {
  if (!isTauriRuntime()) return getDemoNovelBundle(bookId);
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<EpubNovelBundle>('load_epub_novel', { bookId });
}

export async function syncNovelPagination(
  bookId: string,
  pageCount: number,
  outline: OutlineItem[],
): Promise<BookRecord | null> {
  if (!isTauriRuntime()) {
    const b = demoState.books.find((x) => x.id === bookId);
    if (b) {
      b.pageCount = pageCount;
      b.outline = outline;
      return { ...b };
    }
    return null;
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<BookRecord>('sync_novel_pagination', { bookId, pageCount, outline });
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
    filters: [{ name: 'Books & Comics', extensions: ['cbz', 'zip', 'epub', 'mobi', 'azw3', 'txt', 'md', 'pdf'] }],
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

function getDemoNovelBundle(bookId: string): EpubNovelBundle {
  const b = demoState.books.find((x) => x.id === bookId);
  return {
    title: b?.title || '银灯书肆录',
    author: b?.author || '林深',
    pageDir: 'ltr',
    coverPath: null,
    spineDocs: [
      {
        path: 'text/ch1.xhtml',
        html: `<html><body>
<h1>第一章 雨夜书灯</h1>
<p>深秋的细雨敲打在青瓦檐角，顺着铜铃滴落成一线微弱的水声。老城南巷尽头的旧书铺早已卸下半扇木门，只有橱窗里那盏黄铜台灯还亮着，在湿漉漉的石板路上铺开一方暖黄的光晕。</p>
<p>店主沈砚合上手中的修书骨刀，端起微凉的焙茶轻啜一口。案头摊着一本民国年间影印的线装书，书脊早已被岁月磨出柔和的毛边，翻开时能闻见淡淡的松烟墨与陈年樟木气息。</p>
<blockquote>「凡善本者，不在装潢之奢华，而在纸墨相安、开卷如晤故人。」</blockquote>
<p>门轴忽然咿呀一响，风裹着潮湿的梧桐叶卷入半尺。来人收起油纸伞，抖落肩头水珠，低声问道：「老板，听说你这里收过一套残缺的《星海测绘志》？」</p>
<p>沈砚抬眼打量这位不速之客。对方手里提着一只旧牛皮公文包，指节修长，袖口沾着一点铅灰，像是常年与旧档案、石印版画打交道的人。他微微颔首，起身走往里间高逾丈余的橡木书架。</p>
<hr/>
<p>书架第三层最深处，静静立着三册深青布面精装本。抽出其中第一册时，相邻的书页发出极轻的沙沙摩擦声，如同旧纸在暗处轻轻呼吸。灯光斜照在米黄轻型纸上，纤细的植物纤维纹理与淡淡的背透墨影清晰可见。</p>
<p>「正是这一套。」来人接过书，指腹沿书口缓缓划过，神情竟有几分动容，「我找了整整七年，没想到它一直安安静静地睡在这条巷子里。」</p>
</body></html>`,
      },
      {
        path: 'text/ch2.xhtml',
        html: `<html><body>
<h1>第二章 旧纸余温</h1>
<p>翌日清晨，雨歇云开。斜斜的日光透过高窗洒在长桌上，把摊开的书页照得温润如玉。书脊内侧形成一道柔和的弧谷，纸页自然垂落，边缘层层叠叠如同微风吹皱的细浪。</p>
<p>沈砚将昨晚留下的书签夹在第三十七页，又在笔记簿里记下纸张克重与装帧年份。对他而言，每一本书都不是冰冷的数据，而是带着温度、重量、气味与翻页声响的器物。</p>
<p>窗外有早班电车叮当作响地驶过，书肆里的钟摆不紧不慢地摇曳。新的一天，就在翻开书页的那一声轻响里开始了。</p>
</body></html>`,
      },
    ],
    toc: [
      { title: '第一章 雨夜书灯', href: 'text/ch1.xhtml', fragment: '', depth: 0 },
      { title: '第二章 旧纸余温', href: 'text/ch2.xhtml', fragment: '', depth: 0 },
    ],
    imageDims: {},
  };
}
