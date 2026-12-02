import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { RenderTask } from 'pdfjs-dist';
import { InkInput, type InkSettings } from './ink/input.ts';
import { sizeCanvas } from './ink/render.ts';
import { LatencyStats } from './ink/stats.ts';
import type { InkStore } from './ink/store.ts';
import type { LoadedPdf, PageSize, PDFDocumentProxy } from './pdf.ts';

const GUTTER = 24; // CSS px of desk around pages

type Props = {
  pdf: LoadedPdf;
  store: InkStore;
  scale: number;
  settings: InkSettings;
  onFitScale: (scale: number) => void;
  statsRef: RefObject<HTMLElement | null>;
};

export function Viewer({ pdf, store, scale, settings, onFitScale, statsRef }: Props) {
  const deskRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<InkInput | null>(null);
  const [near, setNear] = useState<ReadonlySet<number>>(() => new Set());

  // The pen path lives outside React.
  useEffect(() => {
    const input = new InkInput(deskRef.current!, store, new LatencyStats(() => statsRef.current));
    inputRef.current = input;
    return () => input.destroy();
  }, [store, statsRef]);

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
    <div className="desk" ref={deskRef}>
      {pdf.sizes.map((size, i) => (
        <PageView key={i} doc={pdf.doc} index={i} size={size} scale={scale} near={near.has(i)} store={store} />
      ))}
    </div>
  );
}

type PageProps = {
  doc: PDFDocumentProxy;
  index: number;
  size: PageSize;
  scale: number;
  near: boolean;
  store: InkStore;
};

const PageView = memo(function PageView({ doc, index, size, scale, near, store }: PageProps) {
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
        <canvas ref={pdfCanvas} className="pdf-canvas" />
        <canvas ref={inkCanvas} className="ink-canvas" />
      </div>
      <div className="page-number">{index + 1}</div>
    </div>
  );
});
