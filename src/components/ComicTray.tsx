import React, { useEffect, useState } from 'react';
import type { BookRecord, NovelTypo, PaperType } from '../types';
import type { ReaderViewState } from '../engine/openBookEngine';
import { TYPO_FONT_ORDER, TYPO_FONTS } from '../engine/novelTypeset';
import { PAPER_PRESETS } from '../engine/paperMaterials';
import { IconChevronLeft, IconChevronRight, IconLoupe, IconSpreadShift } from './Icons';

interface ComicTrayProps {
  book: BookRecord;
  state: ReaderViewState;
  loupeOn: boolean;
  novelTypo?: NovelTypo;
  onChangeNovelTypo?: (patch: Partial<NovelTypo>) => void;
  onTurnPhysical: (dir: 1 | -1) => void;
  onJumpPage: (page: number) => void;
  onToggleRtl: () => void;
  onShiftSpreadOffset: () => void;
  onSelectPaper: (paper: PaperType) => void;
  onToggleLoupe: () => void;
  onResetZoom: () => void;
}

const PAPER_ORDER: PaperType[] = ['news', 'coated', 'antique', 'wove'];

export const ComicTray: React.FC<ComicTrayProps> = ({
  book,
  state,
  loupeOn,
  novelTypo,
  onChangeNovelTypo,
  onTurnPhysical,
  onJumpPage,
  onToggleRtl,
  onShiftSpreadOffset,
  onSelectPaper,
  onToggleLoupe,
  onResetZoom,
}) => {
  const [popover, setPopover] = useState<'none' | 'goto' | 'paper' | 'typo'>('none');
  const activePage = state.rtl
    ? (state.rightPage ?? state.leftPage ?? 1)
    : (state.leftPage ?? state.rightPage ?? 1);
  const [sliderPage, setSliderPage] = useState(activePage);

  useEffect(() => {
    setSliderPage(activePage);
  }, [activePage]);

  const spreadLabel = (() => {
    const l = state.leftPage;
    const r = state.rightPage;
    if (l && r) return `${l} – ${r}`;
    if (l) return `${l}`;
    if (r) return `${r}`;
    return '—';
  })();

  const currentPaper = PAPER_PRESETS[state.paperType] || PAPER_PRESETS.wove;

  return (
    <div className="tray-wrap" role="toolbar" aria-label="阅读控制条">
      {popover === 'goto' && (
        <div className="tray-popover goto-popover">
          <div className="popover-head">
            <span>跳转到指定页</span>
            <strong>
              {sliderPage} / {book.pageCount}
            </strong>
          </div>
          <input
            type="range"
            min={1}
            max={Math.max(1, book.pageCount)}
            value={sliderPage}
            dir={state.rtl ? 'rtl' : 'ltr'}
            onChange={(e) => {
              const p = Number(e.target.value);
              setSliderPage(p);
              onJumpPage(p);
            }}
            className="page-slider"
          />
          <div className="popover-hint">{state.rtl ? '← 滑向左端向后翻阅（右开）' : '滑向右端向后翻阅（左开） →'}</div>
        </div>
      )}

      {popover === 'typo' && book.kind === 'novel' && novelTypo && onChangeNovelTypo && (
        <div className="tray-popover typo-popover">
          <div className="popover-head">
            <span>实体书排版</span>
            <strong>{Math.round(novelTypo.size * 100)}%</strong>
          </div>

          <div className="typo-row">
            <span className="typo-label">字体</span>
            <div className="typo-seg">
              {TYPO_FONT_ORDER.map((fk) => (
                <button
                  key={fk}
                  type="button"
                  className={novelTypo.font === fk ? 'typo-chip active' : 'typo-chip'}
                  onClick={() => onChangeNovelTypo({ font: fk })}
                >
                  {TYPO_FONTS[fk].zhLabel}
                </button>
              ))}
            </div>
          </div>

          <div className="typo-row">
            <span className="typo-label">字号</span>
            <div className="typo-seg">
              <button
                type="button"
                className="typo-chip"
                onClick={() => onChangeNovelTypo({ size: Math.max(0.78, +(novelTypo.size - 0.08).toFixed(2)) })}
              >
                A−
              </button>
              <button
                type="button"
                className="typo-chip"
                onClick={() => onChangeNovelTypo({ size: 1.0 })}
              >
                标准
              </button>
              <button
                type="button"
                className="typo-chip"
                onClick={() => onChangeNovelTypo({ size: Math.min(1.42, +(novelTypo.size + 0.08).toFixed(2)) })}
              >
                A+
              </button>
            </div>
          </div>

          <div className="typo-row">
            <span className="typo-label">行距</span>
            <div className="typo-seg">
              {[
                { label: '紧凑', val: 1.48 },
                { label: '适中', val: 1.66 },
                { label: '舒朗', val: 1.86 },
              ].map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  className={Math.abs(novelTypo.leading - opt.val) < 0.08 ? 'typo-chip active' : 'typo-chip'}
                  onClick={() => onChangeNovelTypo({ leading: opt.val })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="typo-row">
            <span className="typo-label">留白</span>
            <div className="typo-seg">
              {[
                { label: '窄', val: 0.84 },
                { label: '标准', val: 1.0 },
                { label: '宽', val: 1.18 },
              ].map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  className={Math.abs(novelTypo.margin - opt.val) < 0.08 ? 'typo-chip active' : 'typo-chip'}
                  onClick={() => onChangeNovelTypo({ margin: opt.val })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {popover === 'paper' && (
        <div className="tray-popover paper-popover">
          <div className="popover-head">
            <span>切换纸张质感</span>
          </div>
          <div className="paper-mini-list">
            {PAPER_ORDER.map((pk) => {
              const p = PAPER_PRESETS[pk];
              return (
                <button
                  key={pk}
                  type="button"
                  className={state.paperType === pk ? 'paper-mini-item active' : 'paper-mini-item'}
                  onClick={() => {
                    onSelectPaper(pk);
                    setPopover('none');
                  }}
                >
                  <span className="paper-dot" style={{ background: p.tint, borderColor: p.edgeTint }} />
                  <span>{p.zhLabel}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="comic-tray">
        {/* Physical Left Turn: turns a leaf from Left -> Right (NEXT page in RTL manga, PREV page in LTR) */}
        <button
          type="button"
          className="tray-btn"
          disabled={!state.canLeft}
          onClick={() => onTurnPhysical(-1)}
          title={state.rtl ? '向左翻页 · 下一页 (←)' : '向左翻页 · 上一页 (←)'}
        >
          <IconChevronLeft size={18} />
        </button>

        {/* Page indicator & scrubber trigger */}
        <button
          type="button"
          className={popover === 'goto' ? 'tray-page-btn active' : 'tray-page-btn'}
          onClick={() => setPopover(popover === 'goto' ? 'none' : 'goto')}
          title="点击拖动页码条快速跳转"
        >
          <span className="tray-pages">{spreadLabel}</span>
          <span className="tray-total">/ {book.pageCount}</span>
        </button>

        {/* Physical Right Turn: turns a leaf from Right -> Left (PREV page in RTL manga, NEXT page in LTR) */}
        <button
          type="button"
          className="tray-btn"
          disabled={!state.canRight}
          onClick={() => onTurnPhysical(1)}
          title={state.rtl ? '向右翻页 · 上一页 (→)' : '向右翻页 · 下一页 (→)'}
        >
          <IconChevronRight size={18} />
        </button>

        <span className="tray-sep" />

        {book.kind === 'novel' && novelTypo && onChangeNovelTypo ? (
          <button
            type="button"
            className={popover === 'typo' ? 'tray-pill active' : 'tray-pill'}
            onClick={() => setPopover(popover === 'typo' ? 'none' : 'typo')}
            title="字体、字号、行距与页边距排版"
          >
            <span>Aa</span>
            <span className="tray-label-sm">排版</span>
          </button>
        ) : (
          <>
            {/* RTL / LTR reading direction */}
            <button
              type="button"
              className="tray-pill"
              onClick={onToggleRtl}
              title={state.rtl ? '当前：右开日漫翻页（点击切换左开）' : '当前：左开翻页（点击切换右开日漫）'}
            >
              {state.rtl ? 'R ← L' : 'L → R'}
            </button>

            {/* Spread offset shift (fixes split double-page spreads in 1 click) */}
            <button
              type="button"
              className="tray-btn"
              onClick={onShiftSpreadOffset}
              title={`跨页错位校准（当前起页=${state.spreadOffset}，点击切换奇偶对齐）`}
            >
              <IconSpreadShift size={16} />
            </button>
          </>
        )}

        {/* Paper stock picker */}
        <button
          type="button"
          className={popover === 'paper' ? 'tray-pill active' : 'tray-pill'}
          onClick={() => setPopover(popover === 'paper' ? 'none' : 'paper')}
          title={`当前纸张：${currentPaper.zhLabel}`}
        >
          <span className="paper-dot" style={{ background: currentPaper.tint, borderColor: currentPaper.edgeTint }} />
          <span className="tray-label-sm">{currentPaper.zhLabel}</span>
        </button>

        {/* High-res Reading Loupe */}
        <button
          type="button"
          className={loupeOn ? 'tray-btn active' : 'tray-btn'}
          onClick={onToggleLoupe}
          title="高清阅读放大镜 (M)"
        >
          <IconLoupe size={16} />
        </button>

        {state.zoom > 1.04 && (
          <>
            <span className="tray-sep" />
            <button type="button" className="tray-pill" onClick={onResetZoom} title="重置缩放 (0)">
              {Math.round(state.zoom * 100)}%
            </button>
          </>
        )}
      </div>
    </div>
  );
};
