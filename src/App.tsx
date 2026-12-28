import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BookOpenPayload,
  BookPrefsPatch,
  BookRecord,
  BookmarkRecord,
  ImportReport,
  KindFilter,
  LightMood,
  NovelTypo,
} from './types';
import {
  getLibrary,
  importPaths,
  isTauriRuntime,
  openBook,
  pdfFileUrl,
  pickAndUploadFiles,
  pickAndUploadFolder,
  removeBook,
  subscribeDragDrop,
  syncNovelPagination,
  syncPdfBookMeta,
  toggleBookmark,
  updateBookPrefs,
  updateBookProgress,
} from './api/bridge';
import {
  checkForAppUpdate,
  getAppVersion,
  installAppUpdate,
  releaseUpdateHandle,
  type AvailableUpdate,
  type UpdateProgress,
} from './api/updater';
import { loadSavedNovelTypo, normalizeNovelTypo } from './engine/novelTypeset';
import { analyzePdfBook, needsPdfAnalysis } from './engine/pdfEngine';
import { StageController } from './engine/stageController';
import type { ReaderViewState } from './engine/openBookEngine';
import { BookDetailsDrawer } from './components/BookDetailsDrawer';
import { ComicTray } from './components/ComicTray';
import {
  IconArrowLeft,
  IconBookmark,
  IconBookOpen,
  IconClose,
  IconDownload,
  IconFilePlus,
  IconFolderPlus,
  IconLamp,
  IconList,
  IconMoon,
  IconRefresh,
  IconSearch,
  IconSliders,
  IconSun,
  IconUpload,
} from './components/Icons';
import { TocDrawer } from './components/TocDrawer';

type DrawerKind = 'none' | 'details' | 'toc';

const MOOD_ORDER: LightMood[] = ['day', 'lamp', 'night'];

function formatImportToast(report: ImportReport): string {
  const parts: string[] = [];
  if (report.added > 0) parts.push(`已加入 ${report.added} 本`);
  if (report.skipped > 0) parts.push(`跳过 ${report.skipped} 本重复`);
  if (report.failed > 0) parts.push(`${report.failed} 项不支持或无法读取`);
  return parts.length > 0 ? parts.join('，') : '未发现可导入的书籍文件';
}

export const App: React.FC = () => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<StageController | null>(null);
  const progressTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [books, setBooks] = useState<BookRecord[]>([]);
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [search, setSearch] = useState('');
  const [mood, setMood] = useState<LightMood>('day');
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null);

  const [activePayload, setActivePayload] = useState<BookOpenPayload | null>(null);
  const [readerState, setReaderState] = useState<ReaderViewState | null>(null);
  const [bookmarks, setBookmarks] = useState<BookmarkRecord[]>([]);
  const [drawer, setDrawer] = useState<DrawerKind>('none');
  const [uploadMenuOpen, setUploadMenuOpen] = useState(false);
  const [dragHovering, setDragHovering] = useState(false);
  const [loupeOn, setLoupeOn] = useState(false);
  const [loupePos, setLoupePos] = useState<{ x: number; y: number } | null>(null);
  const [chromeQuiet, setChromeQuiet] = useState(false);
  const [importing, setImporting] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [novelTypo, setNovelTypo] = useState<NovelTypo>(() => loadSavedNovelTypo());
  const [appVersion, setAppVersion] = useState<string>('');
  const [pendingUpdate, setPendingUpdate] = useState<AvailableUpdate | null>(null);
  const [updateCardOpen, setUpdateCardOpen] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgress | null>(null);
  const chromeTimerRef = useRef<number | null>(null);
  const pdfJobsRef = useRef<Map<string, Promise<BookRecord | null>>>(new Map());
  const pendingUpdateRef = useRef<AvailableUpdate | null>(null);
  pendingUpdateRef.current = pendingUpdate;

  const isTauri = isTauriRuntime();
  const inReader = !!activePayload;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2800);
  }, []);

  /** Extract true page count, cover, outline, comic/document kind & double-page spreads for any PDF book. */
  const ensurePdfIndexed = useCallback(
    (book: BookRecord): Promise<BookRecord | null> => {
      if (!isTauri || !needsPdfAnalysis(book)) return Promise.resolve(book);
      const existing = pdfJobsRef.current.get(book.id);
      if (existing) return existing;
      const url = pdfFileUrl(book.id);
      if (!url) return Promise.resolve(book);

      const job = analyzePdfBook(book, url)
        .then(({ meta, coverJpeg }) => syncPdfBookMeta(book.id, meta, coverJpeg))
        .then((updated) => {
          setBooks((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
          return updated;
        })
        .catch((err) => {
          console.error(`[Vellum] PDF index failed for ${book.title}:`, err);
          return null;
        })
        .finally(() => {
          pdfJobsRef.current.delete(book.id);
        });
      pdfJobsRef.current.set(book.id, job);
      return job;
    },
    [isTauri],
  );

  const indexPendingPdfs = useCallback(
    async (list: BookRecord[], notify = false) => {
      if (!isTauri) return;
      const pending = list.filter((b) => needsPdfAnalysis(b));
      if (!pending.length) return;
      if (notify) showToast(`正在解析 ${pending.length} 本 PDF 页面与封面…`);
      let ok = 0;
      for (const b of pending) {
        const res = await ensurePdfIndexed(b);
        if (res) ok++;
      }
      if (notify && ok > 0) showToast(`已完成 ${ok} 本 PDF 解析`);
    },
    [ensurePdfIndexed, isTauri, showToast],
  );

  const filteredBooks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return books.filter((b) => {
      if (kindFilter !== 'all' && b.kind !== kindFilter) return false;
      if (!q) return true;
      return (
        b.title.toLowerCase().includes(q) ||
        b.author.toLowerCase().includes(q) ||
        b.series.toLowerCase().includes(q) ||
        b.fileName.toLowerCase().includes(q)
      );
    });
  }, [books, kindFilter, search]);

  const selectedBook = useMemo(
    () => books.find((b) => b.id === selectedBookId) ?? filteredBooks[0] ?? null,
    [books, filteredBooks, selectedBookId],
  );

  const activeBook = useMemo(() => {
    if (!activePayload) return null;
    return books.find((b) => b.id === activePayload.book.id) ?? activePayload.book;
  }, [activePayload, books]);

  const handleOpenBook = useCallback(
    async (book: BookRecord) => {
      try {
        if (isTauri && needsPdfAnalysis(book)) {
          showToast(`正在解析《${book.title}》PDF 页面与封面…`);
          await ensurePdfIndexed(book);
        }
        const payload = await openBook(book.id);
        setActivePayload(payload);
        setBookmarks(payload.bookmarks);
        setDrawer('none');
        setUploadMenuOpen(false);
        setLoupeOn(false);
        setLoupePos(null);
        stageRef.current?.openReader(payload);
      } catch (err) {
        showToast(`无法打开《${book.title}》：${String(err)}`);
      }
    },
    [ensurePdfIndexed, isTauri, showToast],
  );

  const openBookRef = useRef(handleOpenBook);
  openBookRef.current = handleOpenBook;

  const handleImportedResult = useCallback(
    (snapshot: { books: BookRecord[] }, report: ImportReport) => {
      const prevIds = new Set(books.map((b) => b.id));
      const newest = snapshot.books.find((b) => !prevIds.has(b.id));
      setBooks(snapshot.books);
      if (newest) {
        setSelectedBookId(newest.id);
      }
      showToast(formatImportToast(report));
      void indexPendingPdfs(snapshot.books, true);
    },
    [books, indexPendingPdfs, showToast],
  );

  const handleImportedRef = useRef(handleImportedResult);
  handleImportedRef.current = handleImportedResult;

  // Mount Three.js stage once
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const stage = new StageController(canvas, {
      onSelectBook: (b) => setSelectedBookId(b?.id ?? null),
      onRequestOpenBook: (b) => {
        void openBookRef.current(b);
      },
      onReaderState: (st) => {
        setReaderState(st);
      },
      onNovelPaginated: (bookId, pageCount, outline) => {
        setBooks((prev) => prev.map((b) => (b.id === bookId ? { ...b, pageCount, outline } : b)));
        setActivePayload((prev) =>
          prev && prev.book.id === bookId ? { ...prev, book: { ...prev.book, pageCount, outline } } : prev,
        );
        void syncNovelPagination(bookId, pageCount, outline).catch(() => {});
      },
      onLoupeSample: (hit) => {
        if (!hit) {
          setLoupePos(null);
          return;
        }
        const lens = 196;
        const pad = 18;
        let x = hit.clientX - lens / 2;
        let y = hit.clientY - lens - 26;
        if (y < pad) y = hit.clientY + 28;
        x = Math.max(pad, Math.min(window.innerWidth - lens - pad, x));
        y = Math.max(pad, Math.min(window.innerHeight - lens - pad, y));
        setLoupePos({ x, y });
        if (loupeCanvasRef.current) {
          stage.openBook.drawLoupeAt(hit.side, hit.u, hit.v, loupeCanvasRef.current);
        }
      },
    });
    stageRef.current = stage;
    return () => {
      stage.dispose();
      stageRef.current = null;
    };
  }, []);

  // Load managed library + subscribe to Tauri native drag-and-drop
  useEffect(() => {
    let alive = true;
    getLibrary()
      .then((snap) => {
        if (!alive) return;
        setBooks(snap.books);
        void indexPendingPdfs(snap.books, false);
      })
      .catch((e) => showToast(`书库读取失败：${String(e)}`));

    let unlistenDrop: (() => void) | null = null;
    subscribeDragDrop({
      onHover: (hovering) => {
        if (alive) setDragHovering(hovering);
      },
      onDrop: (paths) => {
        if (!alive || !paths.length) return;
        setImporting(true);
        importPaths(paths)
          .then(({ snapshot, report }) => {
            if (!alive) return;
            handleImportedRef.current(snapshot, report);
          })
          .catch((err) => showToast(`导入失败：${String(err)}`))
          .finally(() => {
            if (alive) setImporting(false);
          });
      },
    }).then((fn) => {
      unlistenDrop = fn;
    });

    return () => {
      alive = false;
      unlistenDrop?.();
    };
  }, [showToast]);

  // Silent startup update check (2.5s after launch, never blocks library load or reading)
  useEffect(() => {
    let alive = true;
    void getAppVersion().then((v) => {
      if (alive) setAppVersion(v);
    });
    if (!isTauri) {
      return () => {
        alive = false;
      };
    }

    const timer = window.setTimeout(() => {
      checkForAppUpdate()
        .then((avail) => {
          if (!alive) {
            void releaseUpdateHandle(avail);
            return;
          }
          if (avail) {
            setPendingUpdate(avail);
            setUpdateCardOpen(true);
          }
        })
        .catch(() => {
          // Offline or GitHub unreachable: ignore silently on automatic startup check
        });
    }, 2500);

    return () => {
      alive = false;
      window.clearTimeout(timer);
      void releaseUpdateHandle(pendingUpdateRef.current);
    };
  }, [isTauri]);

  const handleManualUpdateCheck = useCallback(async () => {
    if (!isTauri) {
      showToast('应用内自动更新仅在桌面客户端中可用');
      return;
    }
    if (pendingUpdate) {
      setUpdateCardOpen((v) => !v);
      return;
    }
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      const avail = await checkForAppUpdate();
      if (avail) {
        setPendingUpdate(avail);
        setUpdateCardOpen(true);
      } else {
        showToast(appVersion ? `当前已是最新版本 (v${appVersion})` : '当前已是最新版本');
      }
    } catch (err) {
      showToast(`检查更新失败：${String(err)}`);
    } finally {
      setCheckingUpdate(false);
    }
  }, [appVersion, checkingUpdate, isTauri, pendingUpdate, showToast]);

  const handleInstallUpdate = useCallback(async () => {
    if (!pendingUpdate || updateProgress) return;
    setUpdateProgress({ phase: 'downloading', downloaded: 0, total: null, percent: 0 });
    try {
      await installAppUpdate(pendingUpdate, (p) => setUpdateProgress(p));
    } catch (err) {
      setUpdateProgress(null);
      showToast(`更新下载或安装失败：${String(err)}`);
    }
  }, [pendingUpdate, showToast, updateProgress]);

  // Sync filtered books onto 3D shelf
  useEffect(() => {
    stageRef.current?.setBooks(filteredBooks, selectedBookId);
  }, [filteredBooks]);

  // Sync lighting mood to DOM + Three.js scene
  useEffect(() => {
    document.documentElement.setAttribute('data-mood', mood);
    stageRef.current?.setMood(mood);
  }, [mood]);

  // Sync loupe flag to stage
  useEffect(() => {
    stageRef.current?.setLoupe(loupeOn);
    if (!loupeOn) setLoupePos(null);
  }, [loupeOn]);

  // Auto-recede reading chrome gently while immersed in the open book; wake immediately on pointer activity
  useEffect(() => {
    if (!inReader || drawer !== 'none') {
      setChromeQuiet(false);
      if (chromeTimerRef.current) window.clearTimeout(chromeTimerRef.current);
      return;
    }
    const scheduleFade = () => {
      setChromeQuiet(false);
      if (chromeTimerRef.current) window.clearTimeout(chromeTimerRef.current);
      chromeTimerRef.current = window.setTimeout(() => setChromeQuiet(true), 2600);
    };
    scheduleFade();
    window.addEventListener('pointermove', scheduleFade, { passive: true });
    return () => {
      window.removeEventListener('pointermove', scheduleFade);
      if (chromeTimerRef.current) window.clearTimeout(chromeTimerRef.current);
    };
  }, [inReader, drawer]);

  // Debounced reading-progress persistence
  useEffect(() => {
    if (!readerState) return;
    if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
    const { bookId, logicalSpread } = readerState;
    progressTimerRef.current = window.setTimeout(() => {
      setBooks((prev) => prev.map((b) => (b.id === bookId ? { ...b, currentSpread: logicalSpread } : b)));
      updateBookProgress(bookId, logicalSpread).catch(() => {});
    }, 350);
    return () => {
      if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
    };
  }, [readerState?.bookId, readerState?.logicalSpread]);

  const handleCloseReader = useCallback(() => {
    if (readerState) {
      updateBookProgress(readerState.bookId, readerState.logicalSpread).catch(() => {});
      setBooks((prev) =>
        prev.map((b) => (b.id === readerState.bookId ? { ...b, currentSpread: readerState.logicalSpread } : b)),
      );
    }
    stageRef.current?.closeReader();
    setActivePayload(null);
    setReaderState(null);
    setLoupeOn(false);
    setLoupePos(null);
    setDrawer('none');
  }, [readerState]);

  const handlePatchPrefs = useCallback(
    async (bookId: string, patch: BookPrefsPatch) => {
      try {
        const updated = await updateBookPrefs(bookId, patch);
        setBooks((prev) => prev.map((b) => (b.id === bookId ? updated : b)));
        if (activePayload && activePayload.book.id === bookId) {
          setActivePayload((prev) => (prev ? { ...prev, book: updated } : prev));
          stageRef.current?.openBook.updatePrefs(updated);
        }
      } catch (err) {
        showToast(`保存偏好失败：${String(err)}`);
      }
    },
    [activePayload, showToast],
  );

  const handleUploadFiles = useCallback(async () => {
    setUploadMenuOpen(false);
    if (!isTauri) {
      showToast('请在桌面客户端中使用上传功能');
      return;
    }
    setImporting(true);
    try {
      const res = await pickAndUploadFiles();
      if (res) {
        handleImportedResult(res.snapshot, res.report);
      }
    } catch (err) {
      showToast(`上传失败：${String(err)}`);
    } finally {
      setImporting(false);
    }
  }, [handleImportedResult, isTauri, showToast]);

  const handleUploadFolder = useCallback(async () => {
    setUploadMenuOpen(false);
    if (!isTauri) {
      showToast('请在桌面客户端中使用文件夹导入功能');
      return;
    }
    setImporting(true);
    try {
      const res = await pickAndUploadFolder();
      if (res) {
        handleImportedResult(res.snapshot, res.report);
      }
    } catch (err) {
      showToast(`导入文件夹失败：${String(err)}`);
    } finally {
      setImporting(false);
    }
  }, [handleImportedResult, isTauri, showToast]);

  const handleRemoveBook = useCallback(
    async (bookId: string) => {
      try {
        const snap = await removeBook(bookId);
        setBooks(snap.books);
        setDrawer('none');
        showToast('已从 Vellum 书库删除');
      } catch (err) {
        showToast(`删除失败：${String(err)}`);
      }
    },
    [showToast],
  );

  const handleToggleBookmark = useCallback(async () => {
    if (!activeBook || !readerState) return;
    const p = readerState.rtl
      ? (readerState.rightPage ?? readerState.leftPage)
      : (readerState.leftPage ?? readerState.rightPage);
    const label = p ? `第 ${p} 页` : `第 ${readerState.logicalSpread + 1} 摊页`;
    try {
      const list = await toggleBookmark(activeBook.id, readerState.logicalSpread, label);
      setBookmarks(list);
      const exists = list.some((x) => x.spread === readerState.logicalSpread);
      showToast(exists ? `已夹入书签（${label}）` : '已取下当前书签');
    } catch (err) {
      showToast(`书签操作失败：${String(err)}`);
    }
  }, [activeBook, readerState, showToast]);

  const cycleMood = useCallback(() => {
    setMood((cur) => MOOD_ORDER[(MOOD_ORDER.indexOf(cur) + 1) % MOOD_ORDER.length]);
  }, []);

  const isBookmarked = !!(readerState && bookmarks.some((b) => b.spread === readerState.logicalSpread));

  // Keyboard navigation
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if (e.key === 'l' || e.key === 'L') {
        cycleMood();
        return;
      }

      if (!inReader) {
        if (e.key === 'ArrowLeft') stageRef.current?.stepShelf(-1);
        else if (e.key === 'ArrowRight') stageRef.current?.stepShelf(1);
        else if (e.key === 'Enter' && selectedBook) void handleOpenBook(selectedBook);
        else if (e.key === 'Escape') {
          if (uploadMenuOpen) setUploadMenuOpen(false);
          else if (drawer !== 'none') setDrawer('none');
        }
        return;
      }

      if (e.key === 'Escape') {
        if (loupeOn) setLoupeOn(false);
        else if (drawer !== 'none') setDrawer('none');
        else handleCloseReader();
      } else if (e.key === 'ArrowLeft') {
        stageRef.current?.openBook.turnPhysical(-1);
      } else if (e.key === 'ArrowRight') {
        stageRef.current?.openBook.turnPhysical(1);
      } else if (e.key === ' ' || e.key === 'PageDown') {
        e.preventDefault();
        stageRef.current?.openBook.next();
      } else if (e.key === 'PageUp') {
        e.preventDefault();
        stageRef.current?.openBook.prev();
      } else if (e.key === 'b' || e.key === 'B') {
        void handleToggleBookmark();
      } else if (e.key === 'm' || e.key === 'M') {
        setLoupeOn((v) => !v);
      } else if (e.key === '+' || e.key === '=') {
        stageRef.current?.adjustZoom(1.22);
      } else if (e.key === '-') {
        stageRef.current?.adjustZoom(1 / 1.22);
      } else if (e.key === '0') {
        stageRef.current?.resetZoom();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    cycleMood,
    drawer,
    handleCloseReader,
    handleOpenBook,
    handleToggleBookmark,
    inReader,
    loupeOn,
    selectedBook,
    uploadMenuOpen,
  ]);

  const counts = useMemo(() => {
    let comic = 0;
    let novel = 0;
    let pdf = 0;
    for (const b of books) {
      if (b.kind === 'comic') comic++;
      else if (b.kind === 'novel') novel++;
      else pdf++;
    }
    return { all: books.length, comic, novel, pdf };
  }, [books]);

  const MoodIcon = mood === 'day' ? IconSun : mood === 'lamp' ? IconLamp : IconMoon;
  const moodTitle = mood === 'day' ? '切换光线：当前日光 (L)' : mood === 'lamp' ? '切换光线：当前暖灯 (L)' : '切换光线：当前夜读 (L)';

  return (
    <div
      className={inReader && chromeQuiet ? 'app-root chrome-quiet' : 'app-root'}
      onClick={() => uploadMenuOpen && setUploadMenuOpen(false)}
    >
      <canvas ref={canvasRef} className={loupeOn ? 'stage-canvas loupe-cursor' : 'stage-canvas'} />

      {/* Top Navigation Chrome */}
      <header className="top-bar">
        {!inReader ? (
          <>
            <div className="top-group upload-anchor" onClick={(e) => e.stopPropagation()}>
              <div className="brand-pill">
                <span className="brand-mark" />
                <span className="brand-name">Vellum</span>
              </div>
              <button
                type="button"
                className={uploadMenuOpen ? 'pill-btn pill-accent active' : 'pill-btn pill-accent'}
                disabled={importing}
                onClick={() => setUploadMenuOpen((v) => !v)}
              >
                <IconUpload size={15} />
                <span>{importing ? '正在导入…' : '上传书籍'}</span>
              </button>

              {uploadMenuOpen && (
                <div className="upload-menu" role="menu">
                  <button type="button" className="upload-menu-item" onClick={() => void handleUploadFiles()}>
                    <IconFilePlus size={16} />
                    <div>
                      <strong>上传书籍文件</strong>
                      <small>CBZ / ZIP / EPUB / TXT / PDF</small>
                    </div>
                  </button>
                  <button type="button" className="upload-menu-item" onClick={() => void handleUploadFolder()}>
                    <IconFolderPlus size={16} />
                    <div>
                      <strong>导入漫画图片文件夹</strong>
                      <small>整卷散图或包含多卷的文件夹</small>
                    </div>
                  </button>
                  <div className="upload-menu-tip">也可直接将文件或文件夹拖入窗口</div>
                </div>
              )}
            </div>

            <div className="top-group">
              <nav className="glass-pill" aria-label="书籍分类">
                {(
                  [
                    ['all', `全部 ${counts.all}`],
                    ['comic', `漫画 ${counts.comic}`],
                    ['novel', `小说 ${counts.novel}`],
                    ['pdf', `PDF ${counts.pdf}`],
                  ] as [KindFilter, string][]
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className={kindFilter === k ? 'filter-btn active' : 'filter-btn'}
                    onClick={() => setKindFilter(k)}
                  >
                    {label}
                  </button>
                ))}
              </nav>
            </div>

            <div className="top-group">
              <div className="search-box">
                <IconSearch size={14} />
                <input
                  type="search"
                  placeholder="搜索书名 / 作者…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <button
                type="button"
                className={updateCardOpen ? 'icon-btn update-badge-btn active' : 'icon-btn update-badge-btn'}
                onClick={() => void handleManualUpdateCheck()}
                disabled={checkingUpdate}
                title={
                  pendingUpdate
                    ? `发现新版本 v${pendingUpdate.version}（点击查看并一键更新）`
                    : appVersion
                      ? `Vellum v${appVersion} · 检查更新`
                      : '检查更新'
                }
              >
                {checkingUpdate ? <IconRefresh size={16} className="spin" /> : <IconDownload size={16} />}
                {pendingUpdate && <span className="update-dot" />}
              </button>
              <button type="button" className="icon-btn" onClick={cycleMood} title={moodTitle}>
                <MoodIcon size={17} />
              </button>
              {selectedBook && (
                <button
                  type="button"
                  className={drawer === 'details' ? 'icon-btn active' : 'icon-btn'}
                  onClick={() => setDrawer(drawer === 'details' ? 'none' : 'details')}
                  title="书籍装帧与偏好"
                >
                  <IconSliders size={16} />
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="top-group">
              <button type="button" className="pill-btn" onClick={handleCloseReader} title="返回书架 (Esc)">
                <IconArrowLeft size={15} />
                <span>书架</span>
              </button>
              <button
                type="button"
                className={drawer === 'toc' ? 'icon-btn active' : 'icon-btn'}
                onClick={() => setDrawer(drawer === 'toc' ? 'none' : 'toc')}
                title="目录与书签"
              >
                <IconList size={17} />
              </button>
            </div>

            <div className="top-group">
              <div className="reader-title-pill" title={activeBook?.title}>
                {activeBook?.title}
              </div>
            </div>

            <div className="top-group">
              <button
                type="button"
                className={isBookmarked ? 'icon-btn active' : 'icon-btn'}
                onClick={handleToggleBookmark}
                title={isBookmarked ? '取消书签 (B)' : '夹入书签 (B)'}
              >
                <IconBookmark size={16} filled={isBookmarked} />
              </button>
              <button
                type="button"
                className={updateCardOpen ? 'icon-btn update-badge-btn active' : 'icon-btn update-badge-btn'}
                onClick={() => void handleManualUpdateCheck()}
                disabled={checkingUpdate}
                title={
                  pendingUpdate
                    ? `发现新版本 v${pendingUpdate.version}（点击查看并一键更新）`
                    : appVersion
                      ? `Vellum v${appVersion} · 检查更新`
                      : '检查更新'
                }
              >
                {checkingUpdate ? <IconRefresh size={16} className="spin" /> : <IconDownload size={16} />}
                {pendingUpdate && <span className="update-dot" />}
              </button>
              <button type="button" className="icon-btn" onClick={cycleMood} title={moodTitle}>
                <MoodIcon size={17} />
              </button>
              <button
                type="button"
                className={drawer === 'details' ? 'icon-btn active' : 'icon-btn'}
                onClick={() => setDrawer(drawer === 'details' ? 'none' : 'details')}
                title="装帧与纸张设置"
              >
                <IconSliders size={16} />
              </button>
            </div>
          </>
        )}
      </header>

      {/* Shelf Selected Book Caption */}
      {!inReader && selectedBook && (
        <div className="shelf-footer">
          <div className="shelf-book-card">
            <div className="shelf-book-info">
              <div className="shelf-book-title">{selectedBook.title}</div>
              <div className="shelf-book-meta">
                {selectedBook.author && <span>{selectedBook.author}</span>}
                <span className="meta-tag">
                  {selectedBook.form === 'paperback' ? '平装单行本' : '精装硬壳'}
                </span>
                <span className="meta-tag">{selectedBook.rtl ? '右开 R←L' : '左开 L→R'}</span>
                <span>{selectedBook.pageCount} 页</span>
              </div>
            </div>
            <div className="shelf-book-actions">
              <button type="button" className="btn btn-primary" onClick={() => void handleOpenBook(selectedBook)}>
                <IconBookOpen size={15} />
                <span>翻开阅读</span>
              </button>
            </div>
          </div>
          <div className="shelf-hint">滚轮或 ← / → 浏览书架 · 点击封面或按 Enter 翻开 · 拖入文件直接上架</div>
        </div>
      )}

      {/* Empty Library Onboarding */}
      {!inReader && books.length === 0 && (
        <div className="empty-overlay">
          <div className="empty-card">
            <h2>你的私人实体书架还是空的</h2>
            <p>
              直接上传漫画或书籍文件，Vellum 会自动复制到内置书库并生成实体书脊与封面，随时离线翻阅。
            </p>
            <div className="empty-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleUploadFiles()}
                disabled={importing}
              >
                <IconFilePlus size={16} />
                <span>{importing ? '正在导入…' : '上传书籍文件'}</span>
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void handleUploadFolder()}
                disabled={importing}
              >
                <IconFolderPlus size={16} />
                <span>导入漫画文件夹</span>
              </button>
            </div>
            <div className="empty-sub">支持 CBZ / ZIP / 图片文件夹 / EPUB / MOBI / TXT / PDF，也可直接拖入窗口</div>
          </div>
        </div>
      )}

      {/* Streamlined Bottom Tray in Reading Mode */}
      {inReader && activeBook && readerState && (
        <ComicTray
          book={activeBook}
          state={readerState}
          loupeOn={loupeOn}
          novelTypo={novelTypo}
          onChangeNovelTypo={(patch) => {
            setNovelTypo((cur) => normalizeNovelTypo({ ...cur, ...patch }));
            stageRef.current?.openBook.setNovelTypo(patch);
          }}
          onTurnPhysical={(dir) => stageRef.current?.openBook.turnPhysical(dir)}
          onJumpPage={(p) => stageRef.current?.openBook.jumpToPage(p)}
          onToggleRtl={() => void handlePatchPrefs(activeBook.id, { rtl: !activeBook.rtl })}
          onShiftSpreadOffset={() => {
            const nextOffset = activeBook.spreadOffset === 3 ? 2 : 3;
            void handlePatchPrefs(activeBook.id, { spreadOffset: nextOffset });
          }}
          onSelectPaper={(paperType) => void handlePatchPrefs(activeBook.id, { paperType })}
          onToggleLoupe={() => setLoupeOn((v) => !v)}
          onResetZoom={() => stageRef.current?.resetZoom()}
        />
      )}

      {/* Side Drawers */}
      <BookDetailsDrawer
        open={drawer === 'details'}
        book={inReader ? activeBook : selectedBook}
        inReader={inReader}
        onClose={() => setDrawer('none')}
        onPatchPrefs={(id, patch) => void handlePatchPrefs(id, patch)}
        onRemoveBook={(id) => void handleRemoveBook(id)}
      />

      <TocDrawer
        open={inReader && drawer === 'toc'}
        outline={activeBook?.outline ?? []}
        bookmarks={bookmarks}
        currentSpread={readerState?.logicalSpread ?? 0}
        onClose={() => setDrawer('none')}
        onJumpPage={(page) => stageRef.current?.openBook.jumpToPage(page)}
        onJumpSpread={(spread) => stageRef.current?.openBook.jumpToLogicalSpread(spread)}
        onRemoveBookmark={(spread, label) => {
          if (!activeBook) return;
          toggleBookmark(activeBook.id, spread, label)
            .then((list) => setBookmarks(list))
            .catch(() => {});
        }}
      />

      {/* Native Drag-and-Drop Overlay */}
      {dragHovering && (
        <div className="drop-overlay">
          <div className="drop-card">
            <IconUpload size={28} />
            <strong>松开鼠标，将书籍加入 Vellum 书库</strong>
            <span>支持 CBZ / ZIP / 图片文件夹 / EPUB / MOBI / TXT / PDF</span>
          </div>
        </div>
      )}

      {/* High-Res Circular Reading Loupe */}
      <div
        className="loupe-lens"
        style={{
          display: loupeOn && loupePos ? 'block' : 'none',
          left: loupePos ? `${loupePos.x}px` : '-999px',
          top: loupePos ? `${loupePos.y}px` : '-999px',
        }}
      >
        <canvas ref={loupeCanvasRef} width={392} height={392} />
      </div>

      {/* In-App Update Card (Shelf Mode) */}
      {!inReader && updateCardOpen && pendingUpdate && (
        <div className="update-card" role="dialog" aria-label="发现新版本">
          <div className="update-card-head">
            <div>
              <strong>发现新版本 v{pendingUpdate.version}</strong>
              <span className="update-sub">当前版本 v{pendingUpdate.currentVersion}</span>
            </div>
            {!updateProgress && (
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                onClick={() => setUpdateCardOpen(false)}
                title="稍后提醒"
              >
                <IconClose size={14} />
              </button>
            )}
          </div>

          {pendingUpdate.notes && <div className="update-notes">{pendingUpdate.notes}</div>}

          {updateProgress ? (
            <div className="update-progress-wrap">
              <div className="update-progress-text">
                <span>
                  {updateProgress.phase === 'installing'
                    ? '校验完成，正在安装并重启…'
                    : `正在下载更新包… ${updateProgress.percent !== null ? `${updateProgress.percent}%` : ''}`}
                </span>
                {updateProgress.total ? (
                  <span>
                    {(updateProgress.downloaded / 1048576).toFixed(1)} / {(updateProgress.total / 1048576).toFixed(1)} MB
                  </span>
                ) : null}
              </div>
              <div className="update-progress-track">
                <div className="update-progress-bar" style={{ width: `${updateProgress.percent ?? 18}%` }} />
              </div>
            </div>
          ) : (
            <div className="update-actions">
              <button type="button" className="btn" onClick={() => setUpdateCardOpen(false)}>
                稍后再说
              </button>
              <button type="button" className="btn btn-primary" onClick={() => void handleInstallUpdate()}>
                <IconDownload size={14} />
                <span>立即更新并重启</span>
              </button>
            </div>
          )}
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};
