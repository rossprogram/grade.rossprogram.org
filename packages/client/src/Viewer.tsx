import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { RenderTask } from 'pdfjs-dist';
import { InkInput, type InkSettings } from './ink/input.ts';
import { sizeCanvas } from './ink/render.ts';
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
};

export function Viewer(props: Props) {
  const { pdf, store, scale, settings, onFitScale, statsRef, readOnly, pins, onPinAt, onPinClick, controlRef } = props;
  const { regionMarks, band, onMarkMove, onPlaceAt } = props;
  const deskRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<InkInput | null>(null);
  const [near, setNear] = useState<ReadonlySet<number>>(() => new Set());

  // The pen path lives outside React.
  useEffect(() => {
    if (readOnly) return;
    const input = new InkInput(deskRef.current!, store, new LatencyStats(() => statsRef?.current ?? null));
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
    if (!el || (e.target as Element).closest('.pin, .region-mark')) return;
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

  // Keep the point at the middle of the screen fixed when zooming.
  const prevScale = useRef(scale);
  useLayoutEffect(() => {
    const desk = deskRef.current!;
    const k = scale / prevScale.current;
    // Skip at the very top so the first fit-width measurement doesn't scroll the document.
    if (k !== 1 && (desk.scrollTop > 0 || desk.scrollLeft > 0)) {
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
        />
      ))}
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
};

const PageView = memo(function PageView(props: PageProps) {
  const { doc, index, count, size, scale, near, store, pins, onPinClick, marks, band, onMarkMove } = props;
  const pdfCanvas = useRef<HTMLCanvasElement>(null);
  const inkCanvas = useRef<HTMLCanvasElement>(null);
  const w = Math.round(size.width * scale);
  const h = Math.round(size.height * scale);
  const pageScale = w / size.width;

  useEffect(() => {
    if (!near) return;
    const canvas = pdfCanvas.current!;
    const ink = inkCanvas.current!;
    const ratio = sizeCanvas(canvas, w, h);
    sizeCanvas(ink, w, h);
    store.attach(index, ink, pageScale, ratio);
    let task: RenderTask | null = null;
    let cancelled = false;
    void (async () => {
      const page = await doc.getPage(index + 1);
      if (cancelled) return;
      task = page.render({ canvas, viewport: page.getViewport({ scale: pageScale * ratio }) });
      try {
        await task.promise;
      } catch {
        /* cancelled by a newer render */
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
      store.detach(index, ink);
      for (const c of [canvas, ink]) c.width = c.height = 0;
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
