import { memo, useEffect, useLayoutEffect, useReducer, useRef, useState, type RefObject } from 'react';
import type { RenderTask } from 'pdfjs-dist';
import { DeskGestures, type ZoomAnchor } from './ink/gestures.ts';
import { InkInput, type InkSettings } from './ink/input.ts';
import { sizeCanvas } from './ink/render.ts';
import { SelectionBox, type Selection } from './ink/Selection.tsx';
import { boundsOf, type Box } from './ink/shapes.ts';
import { LatencyStats } from './ink/stats.ts';
import type { InkStore } from './ink/store.ts';
import type { LoadedPdf, PageSize, PDFDocumentProxy } from './pdf.ts';

const GUTTER = 24; // CSS px of desk around pages

/** A pinned note's marker on a page, in PDF points. */
export type PinView = { id: string; label: string; page: number; x: number; y: number; selected?: boolean };

export type ViewerControl = { scrollToPage(page: number, y?: number): void };

/** Where a problem starts (a navigation aid, ARCHITECTURE.md §5.4). */
export type RegionMark = { problemId: string; label: string; page: number; y: number; current: boolean };
/** The current problem's extent, as one segment per page it spans. */
export type BandSegment = { page: number; top: number; bottom: number };

type Props = {
  pdf: LoadedPdf;
  store: InkStore;
  scale: number;
  settings: InkSettings;
  onFitScale: (scale: number) => void;
  statsRef?: RefObject<HTMLElement | null>;
  /** Students viewing returned work: no ink input at all. */
  readOnly?: boolean;
  pins?: PinView[];
  /** The pin tool was used at a point (PDF points). */
  onPinAt?: (page: number, x: number, y: number) => void;
  onPinClick?: (id: string) => void;
  controlRef?: RefObject<ViewerControl | null>;
  regionMarks?: RegionMark[];
  band?: BandSegment[];
  /** A start marker was dragged to a new height on its page. */
  onMarkMove?: (problemId: string, page: number, y: number) => void;
  /** While set, the next tap on a page reports where (placing a problem's start). */
  onPlaceAt?: ((page: number, y: number) => void) | null;
  /** Pinch or trackpad zoom chose a new scale (clamped by the caller to the same range). */
  onZoom?: (scale: number) => void;
};

export const MIN_SCALE = 0.25;
export const MAX_SCALE = 6;

export function Viewer(props: Props) {
  const { pdf, store, scale, settings, onFitScale, statsRef, readOnly, pins, onPinAt, onPinClick, controlRef } = props;
  const { regionMarks, band, onMarkMove, onPlaceAt, onZoom } = props;
  const deskRef = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const gesturesRef = useRef<DeskGestures | null>(null);
  const zoomAnchor = useRef<ZoomAnchor | null>(null);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const onZoomRef = useRef(onZoom);
  onZoomRef.current = onZoom;
  const [toast, setToast] = useState<{ text: string; n: number } | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 1200);
    return () => clearTimeout(t);
  }, [toast]);

  // Pinch and trackpad zoom; two- and three-finger taps undo and redo (writers only).
  useEffect(() => {
    if (!onZoomRef.current) return;
    const g = new DeskGestures(deskRef.current!, pagesRef.current!, {
      scale: () => scaleRef.current,
      minScale: MIN_SCALE,
      maxScale: MAX_SCALE,
      onZoom: (next, anchor) => {
        zoomAnchor.current = anchor;
        onZoomRef.current?.(next);
        // If the scale didn't change (already at a limit), nothing re-renders: drop the preview now.
        if (Math.abs(next - scaleRef.current) < 1e-6) {
          zoomAnchor.current = null;
          g.clearPreview();
        }
      },
      ...(readOnly
        ? {}
        : {
            onUndo: () => {
              const can = store.undo.canUndo();
              store.undo.undo();
              setToast((t) => ({ text: can ? 'Undone' : 'Nothing to undo', n: (t?.n ?? 0) + 1 }));
            },
            onRedo: () => {
              const can = store.undo.canRedo();
              store.undo.redo();
              setToast((t) => ({ text: can ? 'Redone' : 'Nothing to redo', n: (t?.n ?? 0) + 1 }));
            },
          }),
    });
    gesturesRef.current = g;
    return () => {
      g.destroy();
      gesturesRef.current = null;
    };
  }, [store, readOnly]);
  const inputRef = useRef<InkInput | null>(null);
  const [near, setNear] = useState<ReadonlySet<number>>(() => new Set());

  // The lasso's selection, kept to strokes that still exist (others may erase them).
  const [selection, setSelection] = useState<Selection | null>(null);
  const [, storeChanged] = useReducer((n: number) => n + 1, 0);
  useEffect(() => store.subscribe(storeChanged), [store]);
  const live = selection ? selection.ids.filter((id) => store.get(id)) : [];
  const selBox: Box | null = live.length ? boundsOf(live.map((id) => store.get(id)!)) : null;
  useEffect(() => {
    if (selection && live.length === 0) setSelection(null);
  });
  useEffect(() => {
    if (settings.tool !== 'lasso') setSelection(null);
  }, [settings.tool]);

  // The pen path lives outside React.
  useEffect(() => {
    if (readOnly) return;
    const input = new InkInput(deskRef.current!, store, new LatencyStats(() => statsRef?.current ?? null));
    input.onLasso = (page, ids) => setSelection(ids.length ? { page, ids } : null);
    inputRef.current = input;
    return () => {
      input.destroy();
      inputRef.current = null;
    };
  }, [store, statsRef, readOnly]);

  useEffect(() => {
    if (!controlRef) return;
    controlRef.current = {
      scrollToPage(page, y = 0) {
        const desk = deskRef.current;
        const el = desk?.querySelector<HTMLElement>(`[data-page="${page}"]`);
        if (!desk || !el) return;
        const top = el.getBoundingClientRect().top - desk.getBoundingClientRect().top + desk.scrollTop;
        desk.scrollTo({ top: top + y * Number(el.dataset.scale) - desk.clientHeight / 3, behavior: 'smooth' });
      },
    };
  }, [controlRef]);

  // The pin tool: a tap (pen, mouse or finger) on a page places a pin.
  const onDeskClick = (e: React.MouseEvent) => {
    const el = (e.target as Element).closest<HTMLElement>('[data-page]');
    if (!el || (e.target as Element).closest('.pin, .region-mark, .lasso-box, .lasso-bar')) return;
    const r = el.getBoundingClientRect();
    const k = Number(el.dataset.scale);
    const page = Number(el.dataset.page);
    if (onPlaceAt) return onPlaceAt(page, (e.clientY - r.top) / k);
    if (settings.tool !== 'pin' || !onPinAt || readOnly) return;
    onPinAt(page, (e.clientX - r.left) / k, (e.clientY - r.top) / k);
  };

  useEffect(() => {
    if (inputRef.current) inputRef.current.settings = settings;
  }, [settings, store]);

  // Fit-width scale follows the desk's width.
  useLayoutEffect(() => {
    const desk = deskRef.current!;
    const maxWidth = Math.max(...pdf.sizes.map((s) => s.width));
    const ro = new ResizeObserver(() => onFitScale(Math.max(0.25, (desk.clientWidth - 2 * GUTTER) / maxWidth)));
    ro.observe(desk);
    return () => ro.disconnect();
  }, [pdf, onFitScale]);

  // Keep a point fixed when zooming: under the fingers or pointer for a pinch, else the middle of the screen.
  const prevScale = useRef(scale);
  useLayoutEffect(() => {
    const desk = deskRef.current!;
    const k = scale / prevScale.current;
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    gesturesRef.current?.clearPreview();
    const el = anchor && desk.querySelector<HTMLElement>(`[data-page="${anchor.page}"]`);
    if (anchor && el) {
      const d = desk.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const ks = Number(el.dataset.scale);
      desk.scrollLeft += r.left - d.left + anchor.x * ks - anchor.deskX;
      desk.scrollTop += r.top - d.top + anchor.y * ks - anchor.deskY;
    } else if (k !== 1 && (desk.scrollTop > 0 || desk.scrollLeft > 0)) {
      // Skip at the very top so the first fit-width measurement doesn't scroll the document.
      const mid = desk.scrollTop + desk.clientHeight / 2;
      desk.scrollTop = mid * k - desk.clientHeight / 2;
      desk.scrollLeft = (desk.scrollLeft + desk.clientWidth / 2) * k - desk.clientWidth / 2;
    }
    prevScale.current = scale;
  }, [scale]);

  // Only pages near the viewport hold canvases (iPad canvas memory is limited).
  useEffect(() => {
    const desk = deskRef.current!;
    const io = new IntersectionObserver(
      (entries) =>
        setNear((prev) => {
          const next = new Set(prev);
          for (const en of entries) {
            const i = Number((en.target as HTMLElement).dataset.page);
            if (en.isIntersecting) next.add(i);
            else next.delete(i);
          }
          return next;
        }),
      { root: desk, rootMargin: '100% 0px' },
    );
    desk.querySelectorAll('[data-page]').forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [pdf]);

  return (
    // Focusable so the pages can be scrolled from the keyboard (arrow keys, Page Up/Down).
    <div
      className={`desk${(settings.tool === 'pin' && !readOnly) || onPlaceAt ? ' pinning' : ''}`}
      ref={deskRef}
      onClick={onDeskClick}
      tabIndex={0}
      role="region"
      aria-label={`Submitted work, ${pdf.sizes.length} page${pdf.sizes.length === 1 ? '' : 's'}`}
    >
      <div className="desk-pages" ref={pagesRef}>
      {pdf.sizes.map((size, i) => (
        <PageView
          key={i}
          doc={pdf.doc}
          index={i}
          count={pdf.sizes.length}
          size={size}
          scale={scale}
          near={near.has(i)}
          store={store}
          pins={pins?.filter((p) => p.page === i)}
          onPinClick={onPinClick}
          marks={regionMarks?.filter((m) => m.page === i)}
          band={band?.filter((b) => b.page === i)}
          onMarkMove={readOnly ? undefined : onMarkMove}
          selection={
            selection && selBox && selection.page === i && !readOnly ? (
              <SelectionBox
                key={live.join()}
                store={store}
                ids={live}
                box={selBox}
                pageScale={scale}
                onMoved={(ids) => setSelection({ page: i, ids })}
                onDone={() => setSelection(null)}
              />
            ) : null
          }
        />
      ))}
      </div>
      {toast && (
        <div key={toast.n} className="desk-toast" role="status">
          {toast.text}
        </div>
      )}
    </div>
  );
}

type PageProps = {
  doc: PDFDocumentProxy;
  index: number;
  count: number;
  size: PageSize;
  scale: number;
  near: boolean;
  store: InkStore;
  pins?: PinView[];
  onPinClick?: (id: string) => void;
  marks?: RegionMark[];
  band?: BandSegment[];
  onMarkMove?: (problemId: string, page: number, y: number) => void;
  /** The lasso selection, when it is on this page. */
  selection?: React.ReactNode;
};

const PageView = memo(function PageView(props: PageProps) {
  const { doc, index, count, size, scale, near, store, pins, onPinClick, marks, band, onMarkMove, selection } = props;
  const pdfCanvas = useRef<HTMLCanvasElement>(null);
  const inkCanvas = useRef<HTMLCanvasElement>(null);
  const w = Math.round(size.width * scale);
  const h = Math.round(size.height * scale);
  const pageScale = w / size.width;

  // Pages far from view give their canvases back (iPad canvas memory is limited).
  useEffect(() => {
    if (near) return;
    for (const c of [pdfCanvas.current!, inkCanvas.current!]) c.width = c.height = 0;
  }, [near]);

  useEffect(() => {
    if (!near) return;
    const canvas = pdfCanvas.current!;
    const ink = inkCanvas.current!;
    // Ink re-renders at once; the page keeps its current image, stretched to the new size,
    // until the new one is ready, so zooming never flashes blank.
    const ratio = sizeCanvas(ink, w, h);
    store.attach(index, ink, pageScale, ratio);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const next = document.createElement('canvas');
    next.width = Math.round(w * ratio);
    next.height = Math.round(h * ratio);
    let task: RenderTask | null = null;
    let cancelled = false;
    void (async () => {
      const page = await doc.getPage(index + 1);
      if (cancelled) return;
      task = page.render({ canvas: next, viewport: page.getViewport({ scale: pageScale * ratio }) });
      try {
        await task.promise;
      } catch {
        return; // cancelled by a newer render
      }
      if (cancelled) return;
      sizeCanvas(canvas, w, h);
      canvas.getContext('2d')!.drawImage(next, 0, 0);
      next.width = next.height = 0;
    })();
    return () => {
      cancelled = true;
      task?.cancel();
      store.detach(index, ink);
      next.width = next.height = 0;
    };
  }, [doc, index, pageScale, w, h, near, store]);

  return (
    <div className="page-wrap">
      <div className="pdf-page" data-page={index} data-scale={pageScale} style={{ width: w, height: h }}>
        <canvas ref={pdfCanvas} className="pdf-canvas" role="img" aria-label={`Page ${index + 1} of ${count}`} />
        {/* Handwritten feedback has no text form; written notes are the text channel. */}
        <canvas ref={inkCanvas} className="ink-canvas" aria-hidden="true" />
        {band?.map((b, i) => (
          <div key={`band-${i}`} className="region-band" style={{ top: b.top * pageScale, height: Math.max(4, (b.bottom - b.top) * pageScale) }} />
        ))}
        {marks?.map((m) => (
          <RegionMarker key={m.problemId} mark={m} pageScale={pageScale} pageHeight={size.height} page={index} onMove={onMarkMove} />
        ))}
        {selection}
        {pins?.map((p) => (
          <button
            key={p.id}
            className={`pin${p.selected ? ' selected' : ''}`}
            style={{ left: p.x * pageScale, top: p.y * pageScale }}
            aria-label={`Pinned note ${p.label}`}
            onClick={(e) => {
              e.stopPropagation();
              onPinClick?.(p.id);
            }}
          >
            {p.label}
          </button>
        ))}
      </div>
      <div className="page-number">{index + 1}</div>
    </div>
  );
});

/**
 * A problem's start, in the page margin. Dragging it (pen, mouse or finger)
 * moves the start on this page: the "one drag" that fixes a wrong split.
 */
function RegionMarker(props: {
  mark: RegionMark;
  pageScale: number;
  pageHeight: number;
  page: number;
  onMove?: (problemId: string, page: number, y: number) => void;
}) {
  const { mark, pageScale, onMove } = props;
  const [dragY, setDragY] = useState<number | null>(null);
  const start = useRef<{ clientY: number; y: number } | null>(null);
  const y = dragY ?? mark.y;
  return (
    <div
      className={`region-mark${mark.current ? ' current' : ''}${onMove ? ' movable' : ''}`}
      style={{ top: y * pageScale }}
      title={onMove ? `Problem ${mark.label} starts here. Drag to move.` : `Problem ${mark.label}`}
      aria-label={`Problem ${mark.label} starts here`}
      onPointerDown={(e) => {
        if (!onMove) return;
        e.stopPropagation();
        e.preventDefault();
        (e.target as Element).setPointerCapture?.(e.pointerId);
        start.current = { clientY: e.clientY, y: mark.y };
      }}
      onPointerMove={(e) => {
        if (!start.current) return;
        const next = start.current.y + (e.clientY - start.current.clientY) / pageScale;
        setDragY(Math.max(0, Math.min(props.pageHeight, next)));
      }}
      onPointerUp={() => {
        if (start.current && dragY !== null && Math.abs(dragY - mark.y) > 1) onMove?.(mark.problemId, props.page, dragY);
        start.current = null;
        setDragY(null);
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {mark.label}
    </div>
  );
}
