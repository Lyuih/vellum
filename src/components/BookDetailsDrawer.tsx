import React, { useEffect, useState } from 'react';
import type { BookForm, BookPrefsPatch, BookRecord, PaperType } from '../types';
import { PAPER_PRESETS } from '../engine/paperMaterials';
import { IconClose, IconTrash } from './Icons';

interface BookDetailsDrawerProps {
  open: boolean;
  book: BookRecord | null;
  inReader: boolean;
  onClose: () => void;
  onPatchPrefs: (bookId: string, patch: BookPrefsPatch) => void;
  onRemoveBook: (bookId: string) => void;
}

const PAPER_ORDER: PaperType[] = ['news', 'coated', 'antique', 'wove'];

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function kindLabel(kind: BookRecord['kind'], format: string): string {
  const k = kind === 'comic' ? '漫画' : kind === 'novel' ? '小说' : 'PDF';
  const f = format === 'folder' ? '图片文件夹' : format.toUpperCase();
  return `${k} · ${f}`;
}

export const BookDetailsDrawer: React.FC<BookDetailsDrawerProps> = ({
  open,
  book,
  inReader,
  onClose,
  onPatchPrefs,
  onRemoveBook,
}) => {
  const [titleDraft, setTitleDraft] = useState('');
  const [authorDraft, setAuthorDraft] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (book) {
      setTitleDraft(book.title);
      setAuthorDraft(book.author);
      setConfirmDelete(false);
    }
  }, [book?.id, book?.title, book?.author]);

  if (!open || !book) return null;

  const commitTitle = () => {
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== book.title) {
      onPatchPrefs(book.id, { title: trimmed });
    } else {
      setTitleDraft(book.title);
    }
  };

  const commitAuthor = () => {
    const trimmed = authorDraft.trim();
    if (trimmed !== book.author) {
      onPatchPrefs(book.id, { author: trimmed });
    }
  };

  const setForm = (form: BookForm) => {
    if (form !== book.form) onPatchPrefs(book.id, { form });
  };

  const setRtl = (rtl: boolean) => {
    if (rtl !== book.rtl) onPatchPrefs(book.id, { rtl });
  };

  const setOffset = (spreadOffset: number) => {
    if (spreadOffset !== book.spreadOffset) onPatchPrefs(book.id, { spreadOffset });
  };

  const setPaper = (paperType: PaperType) => {
    if (paperType !== book.paperType) onPatchPrefs(book.id, { paperType });
  };

  return (
    <aside className="drawer drawer-right" aria-label="书籍装帧与阅读偏好">
      <div className="drawer-header">
        <div>
          <h2 className="drawer-title">书籍与装帧</h2>
          <p className="drawer-sub">{kindLabel(book.kind, book.format)}</p>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} title="关闭">
          <IconClose size={17} />
        </button>
      </div>

      <div className="drawer-section">
        <label className="field-label" htmlFor="vellum-book-title">
          书名
        </label>
        <input
          id="vellum-book-title"
          className="text-input"
          value={titleDraft}
          onChange={(e) => setTitleDraft(e.target.value)}
          onBlur={commitTitle}
          onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget.blur(), commitTitle())}
        />

        <label className="field-label" htmlFor="vellum-book-author">
          作者 / 社团
        </label>
        <input
          id="vellum-book-author"
          className="text-input"
          value={authorDraft}
          placeholder="未标注作者"
          onChange={(e) => setAuthorDraft(e.target.value)}
          onBlur={commitAuthor}
          onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget.blur(), commitAuthor())}
        />
      </div>

      <div className="drawer-section">
        <div className="field-label">实体装帧形态</div>
        <div className="segmented">
          <button
            type="button"
            className={book.form === 'paperback' ? 'seg-btn active' : 'seg-btn'}
            onClick={() => setForm('paperback')}
          >
            平装单行本
          </button>
          <button
            type="button"
            className={book.form === 'hardcover' ? 'seg-btn active' : 'seg-btn'}
            onClick={() => setForm('hardcover')}
          >
            精装硬壳
          </button>
        </div>
      </div>

      <div className="drawer-section">
        <div className="field-label">翻页方向</div>
        <div className="segmented">
          <button
            type="button"
            className={book.rtl ? 'seg-btn active' : 'seg-btn'}
            onClick={() => setRtl(true)}
          >
            右开 · R ← L
          </button>
          <button
            type="button"
            className={!book.rtl ? 'seg-btn active' : 'seg-btn'}
            onClick={() => setRtl(false)}
          >
            左开 · L → R
          </button>
        </div>
      </div>

      <div className="drawer-section">
        <div className="field-label">跨页起页对齐</div>
        <div className="segmented segmented-3">
          <button
            type="button"
            className={book.spreadOffset === 3 ? 'seg-btn active' : 'seg-btn'}
            onClick={() => setOffset(3)}
            title="第 1 页为封面，第 2 页在封二，第 3 页起对页"
          >
            标准 (3)
          </button>
          <button
            type="button"
            className={book.spreadOffset === 2 ? 'seg-btn active' : 'seg-btn'}
            onClick={() => setOffset(2)}
            title="第 1 页为封面，第 2 页起对页（修正双页跨图错位）"
          >
            错位校准 (2)
          </button>
          <button
            type="button"
            className={book.spreadOffset === 1 ? 'seg-btn active' : 'seg-btn'}
            onClick={() => setOffset(1)}
            title="第 1 页起直接作为内页"
          >
            全内页 (1)
          </button>
        </div>
      </div>

      <div className="drawer-section">
        <div className="field-label">纸张质感</div>
        <div className="paper-grid">
          {PAPER_ORDER.map((pk) => {
            const p = PAPER_PRESETS[pk];
            return (
              <button
                key={pk}
                type="button"
                className={book.paperType === pk ? 'paper-card active' : 'paper-card'}
                onClick={() => setPaper(pk)}
              >
                <span className="paper-swatch" style={{ background: p.tint, borderColor: p.edgeTint }} />
                <span className="paper-names">
                  <strong>{p.zhLabel}</strong>
                  <small>{p.label}</small>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="drawer-section meta-kv">
        <div>
          <span>页数</span>
          <strong>{book.pageCount} 页</strong>
        </div>
        <div>
          <span>体积</span>
          <strong>{formatSize(book.sizeBytes)}</strong>
        </div>
        <div className="meta-path-row">
          <span>文件</span>
          <code title={book.fileName}>{book.fileName || book.title}</code>
        </div>
      </div>

      {!inReader && (
        <div className="drawer-section">
          <button
            type="button"
            className={confirmDelete ? 'btn btn-danger-solid' : 'btn btn-danger-outline'}
            onClick={() => {
              if (!confirmDelete) {
                setConfirmDelete(true);
              } else {
                setConfirmDelete(false);
                onRemoveBook(book.id);
              }
            }}
            onBlur={() => setConfirmDelete(false)}
          >
            <IconTrash size={15} />
            <span>{confirmDelete ? '再次点击确认永久删除' : '从书库删除本书'}</span>
          </button>
        </div>
      )}
    </aside>
  );
};
