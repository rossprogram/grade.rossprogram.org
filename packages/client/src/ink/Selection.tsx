import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { INK_RGB, PEN_COLORS, type PenColor } from '@grade/shared';
import { canvasRatio, fillStroke } from './render.ts';
import { translated, type Box } from './shapes.ts';
import type { InkStore } from './store.ts';

/** Lassoed strokes on one page. */
export type Selection = { page: number; ids: string[] };

const PAD = 6; // CSS px around the strokes

/**
 * The lasso selection on its page: a dashed box to drag (pen, mouse or
 * finger), and a bar to recolour or delete. While dragging, the strokes are
 * drawn here and left off the page canvas, so they move with the box.
 */
export function SelectionBox(props: {
  store: InkStore;
  ids: string[];
  box: Box;
  pageScale: number;
  onMoved(ids: string[]): void;
  onDone(): void;
}) {
  const { store, ids, box, pageScale: k } = props;
  const el = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; dx: number; dy: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const left = box.x0 * k - PAD;
  const top = box.y0 * k - PAD;
  const width = (box.x1 - box.x0) * k + 2 * PAD;
  const height = (box.y1 - box.y0) * k + 2 * PAD;

  // Focus the box so the keyboard works at once.
  useEffect(() => el.current?.focus({ preventScroll: true }), []);

  const moveBy = (dx: number, dy: number) => {
    if (dx === 0 && dy === 0) return;
    props.onMoved(store.replace(ids, (s) => ({ points: translated(s.points, dx, dy) })));
  };

  const paintDragged = () => {
    const c = canvas.current!;
    const ratio = canvasRatio(width, height);
    c.width = Math.round(width * ratio);
    c.height = Math.round(height * ratio);
    const ctx = c.getContext('2d')!;
    ctx.setTransform(k * ratio, 0, 0, k * ratio, (PAD - box.x0 * k) * ratio, (PAD - box.y0 * k) * ratio);
    for (const id of ids) {
      const s = store.get(id);
      if (s) fillStroke(ctx, s, store.pathFor(id, s));
    }
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || (e.target as Element).closest('button')) return;
    e.preventDefault();
    e.stopPropagation();
    el.current!.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, dy: 0 };
    paintDragged();
    store.setHidden(ids);
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    d.dx = e.clientX - d.x;
    d.dy = e.clientY - d.y;
    el.current!.style.transform = `translate(${d.dx}px, ${d.dy}px)`;
  };
  const onPointerUp = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    drag.current = null;
    el.current!.style.transform = '';
    store.setHidden([]);
    setDragging(false);
    if (e.type === 'pointerup') moveBy(d.dx / k, d.dy / k);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const step = e.shiftKey ? 10 : 1; // PDF points
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (arrows[e.key]) moveBy(...arrows[e.key]!);
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      eraseAll();
    } else if (e.key === 'Escape') props.onDone();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const eraseAll = () => {
    store.undo.stopCapturing(); // its own undo step
    store.erase(ids);
    props.onDone();
  };
  const recolour = (color: PenColor) => props.onMoved(store.replace(ids, () => ({ color })));
  const n = ids.length;
  // The bar sits above the box, or below it near the top of the page.
  const barBelow = top < 56;

  return (
    <>
      <div
        ref={el}
        className={`lasso-box${dragging ? ' dragging' : ''}`}
        style={{ left, top, width, height }}
        tabIndex={0}
        role="group"
        aria-label={`Selected ink: ${n} stroke${n === 1 ? '' : 's'}. Drag or use the arrow keys to move; Delete removes; Escape ends the selection.`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
      >
        <canvas ref={canvas} hidden={!dragging} />
      </div>
      {!dragging && (
        <div className="lasso-bar" role="toolbar" aria-label="Selected ink" style={{ left, top: barBelow ? top + height + 8 : top - 52 }}>
          <span className="lasso-count">{n}</span>
          {PEN_COLORS.map((c) => (
            <button key={c} className="tool" aria-label={`Recolour ${c}`} title={`Recolour ${c}`} onClick={() => recolour(c)}>
              <span className="swatch" style={{ background: INK_RGB[c] }} />
            </button>
          ))}
          <button
            className="tool text-tool"
            onClick={eraseAll}
          >
            Delete
          </button>
          <button className="tool text-tool" onClick={props.onDone}>
            Done
          </button>
        </div>
      )}
    </>
  );
}
