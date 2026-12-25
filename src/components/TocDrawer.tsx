import React, { useState } from 'react';
import type { BookmarkRecord, OutlineItem } from '../types';
import { IconBookmark, IconClose, IconTrash } from './Icons';

interface TocDrawerProps {
  open: boolean;
  outline: OutlineItem[];
  bookmarks: BookmarkRecord[];
  currentSpread: number;
  onClose: () => void;
  onJumpPage: (page: number) => void;
  onJumpSpread: (spread: number) => void;
  onRemoveBookmark: (spread: number, label: string) => void;
}

export const TocDrawer: React.FC<TocDrawerProps> = ({
  open,
  outline,
  bookmarks,
  currentSpread,
  onClose,
  onJumpPage,
  onJumpSpread,
  onRemoveBookmark,
}) => {
  const [tab, setTab] = useState<'toc' | 'bookmarks'>('toc');

  if (!open) return null;

  return (
    <aside className="drawer drawer-left" aria-label="目录与书签">
      <div className="drawer-header">
        <div className="segmented compact-seg">
          <button
            type="button"
            className={tab === 'toc' ? 'seg-btn active' : 'seg-btn'}
            onClick={() => setTab('toc')}
          >
            目录 ({outline.length})
          </button>
          <button
            type="button"
            className={tab === 'bookmarks' ? 'seg-btn active' : 'seg-btn'}
            onClick={() => setTab('bookmarks')}
          >
            书签 ({bookmarks.length})
          </button>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} title="关闭">
          <IconClose size={17} />
        </button>
      </div>

      <div className="drawer-scroll">
        {tab === 'toc' ? (
          outline.length === 0 ? (
            <div className="drawer-empty">本书未包含章节目录信息，可在底部页码条中快速跳转。</div>
          ) : (
            <ul className="toc-list">
              {outline.map((item, idx) => (
                <li key={`${item.page}-${idx}`}>
                  <button
                    type="button"
                    className="toc-item"
                    style={{ paddingLeft: `${12 + Math.min(item.depth, 3) * 14}px` }}
                    onClick={() => {
                      onJumpPage(item.page);
                      onClose();
                    }}
                  >
                    <span className="toc-title">{item.title}</span>
                    <span className="toc-page">P.{item.page}</span>
                  </button>
                </li>
              ))}
            </ul>
          )
        ) : bookmarks.length === 0 ? (
          <div className="drawer-empty">还没有书签。阅读时按 B 或点击右上角书签图标即可夹入书签。</div>
        ) : (
          <ul className="toc-list">
            {bookmarks.map((bm) => (
              <li key={bm.id} className={bm.spread === currentSpread ? 'bm-row current' : 'bm-row'}>
                <button
                  type="button"
                  className="toc-item"
                  onClick={() => {
                    onJumpSpread(bm.spread);
                    onClose();
                  }}
                >
                  <span className="toc-title">
                    <IconBookmark size={14} filled /> {bm.label || `第 ${bm.spread + 1} 摊页`}
                  </span>
                </button>
                <button
                  type="button"
                  className="icon-btn danger-hover"
                  onClick={() => onRemoveBookmark(bm.spread, bm.label)}
                  title="移除此书签"
                >
                  <IconTrash size={14} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
};
