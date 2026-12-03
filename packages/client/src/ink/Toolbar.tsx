import { useEffect, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { INK_RGB, PEN_COLORS, type PenColor } from '@grade/shared';
import type { InkSettings, Size, Tool } from './input.ts';
import type { InkStore } from './store.ts';

export type ZoomControls = { zoomIn(): void; zoomOut(): void; fit(): void; isFit: boolean };

/**
 * The pen toolbar (PLAN.md, Visual design): 44px targets, usable from either
 * side. Shared by the grading view and the pen spike.
 */
export function PenToolbar(props: {
  settings: InkSettings;
  setSettings: Dispatch<SetStateAction<InkSettings>>;
  store: InkStore | null;
  zoom: ZoomControls;
  side: 'left' | 'right';
  onFlip(): void;
  /** Offer the pin tool (grading view). */
  pin?: boolean;
}) {
  const { settings, setSettings, store, zoom } = props;
  const setTool = (tool: Tool) => setSettings((s) => ({ ...s, tool }));
  const setColor = (color: PenColor) =>
    setSettings((s) => ({ ...s, color, tool: s.tool === 'eraser' || s.tool === 'pin' || s.tool === 'lasso' ? 'pen' : s.tool }));
  const setSize = (size: Size) => setSettings((s) => ({ ...s, size }));

  return (
    <nav className={`toolbar ${props.side}`} aria-label="Pen tools">
      <ToolBtn label="Pen (P)" active={settings.tool === 'pen'} onClick={() => setTool('pen')}>
        <PenIcon />
      </ToolBtn>
      <ToolBtn label="Highlighter (H)" active={settings.tool === 'highlighter'} onClick={() => setTool('highlighter')}>
        <HighlighterIcon />
      </ToolBtn>
      <ToolBtn label="Stroke eraser (E)" active={settings.tool === 'eraser'} onClick={() => setTool('eraser')}>
        <EraserIcon />
      </ToolBtn>
      <ToolBtn label="Lasso: select ink to move, recolour or delete (L)" active={settings.tool === 'lasso'} onClick={() => setTool('lasso')}>
        <LassoIcon />
      </ToolBtn>
      {props.pin && (
        <ToolBtn label="Add a pinned note (N)" active={settings.tool === 'pin'} onClick={() => setTool('pin')}>
          <PinIcon />
        </ToolBtn>
      )}
      <hr />
      {PEN_COLORS.map((c) => (
        <ToolBtn key={c} label={`Ink: ${c}`} active={settings.color === c} onClick={() => setColor(c)}>
          <span className="swatch" style={{ background: INK_RGB[c] }} />
        </ToolBtn>
      ))}
      <hr />
      {([0, 1, 2] as const).map((sz) => (
        <ToolBtn key={sz} label={['Fine', 'Medium', 'Broad'][sz]!} active={settings.size === sz} onClick={() => setSize(sz)}>
          <span className="dot" style={{ width: 3 + sz * 4, height: 3 + sz * 4 }} />
        </ToolBtn>
      ))}
      <hr />
      <ToolBtn label="Undo your ink" disabled={!store?.undo.canUndo()} onClick={() => store?.undo.undo()}>
        <UndoIcon />
      </ToolBtn>
      <ToolBtn label="Redo" disabled={!store?.undo.canRedo()} onClick={() => store?.undo.redo()}>
        <UndoIcon flip />
      </ToolBtn>
      <hr />
      <ToolBtn label="Zoom in" onClick={zoom.zoomIn}>
        +
      </ToolBtn>
      <ToolBtn label="Fit width" active={zoom.isFit} onClick={zoom.fit}>
        <span className="text-btn">fit</span>
      </ToolBtn>
      <ToolBtn label="Zoom out" onClick={zoom.zoomOut}>
        −
      </ToolBtn>
      <div className="spacer" />
      <ToolBtn label="Move toolbar to the other side" onClick={props.onFlip}>
        ⇆
      </ToolBtn>
    </nav>
  );
}

/** P, H, E, L, N switch tools; ⌘Z / ⇧⌘Z undo and redo ink. Ignored while typing. */
export function usePenShortcuts(store: InkStore | null, setSettings: Dispatch<SetStateAction<InkSettings>>, pin = false) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
      const mod = e.metaKey || e.ctrlKey;
      const tool = (tool: Tool) => setSettings((s) => ({ ...s, tool }));
      if (mod && e.key.toLowerCase() === 'z' && store) {
        e.preventDefault();
        if (e.shiftKey) store.undo.redo();
        else store.undo.undo();
      } else if (!mod && e.key === 'p') tool('pen');
      else if (!mod && e.key === 'h') tool('highlighter');
      else if (!mod && e.key === 'e') tool('eraser');
      else if (!mod && e.key === 'l') tool('lasso');
      else if (!mod && e.key === 'n' && pin) tool('pin');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [store, setSettings, pin]);
}

export function ToolBtn(props: { label: string; active?: boolean; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      className={`tool${props.active ? ' active' : ''}`}
      title={props.label}
      aria-label={props.label}
      aria-pressed={props.active}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

const svg = { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true };

const PenIcon = () => (
  <svg {...svg}>
    <path d="M4 20l1-5L16 4l4 4L9 19l-5 1z" />
    <path d="M14 6l4 4" />
  </svg>
);
const HighlighterIcon = () => (
  <svg {...svg}>
    <path d="M9 15l-3 3v2h5l2-2" />
    <path d="M9 15l8-11 4 4-11 8z" />
  </svg>
);
const EraserIcon = () => (
  <svg {...svg}>
    <path d="M8 20h12" />
    <path d="M4 15L14 5l5 5-9 9H8l-4-4z" />
  </svg>
);
const LassoIcon = () => (
  <svg {...svg}>
    <ellipse cx="12" cy="10" rx="8" ry="5.5" strokeDasharray="3 2.5" />
    <path d="M7 14.5c-1 2 0 4 2 4.5" />
  </svg>
);
const PinIcon = () => (
  <svg {...svg}>
    <rect x="5" y="5" width="14" height="14" />
    <path d="M12 9v6M9 12h6" />
  </svg>
);
const UndoIcon = ({ flip }: { flip?: boolean }) => (
  <svg {...svg} style={flip ? { transform: 'scaleX(-1)' } : undefined}>
    <path d="M9 8H5V4" />
    <path d="M5 8a8 8 0 1 1 1.5 9" />
  </svg>
);
