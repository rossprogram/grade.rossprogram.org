import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { INK_RGB, PEN_COLORS, type PenColor } from '@grade/shared';
import type { InkSettings, Size, Tool } from './ink/input.ts';
import { InkStore } from './ink/store.ts';
import { openLocalLayer, spikeAuthor } from './layerDoc.ts';
import { loadPdf, type LoadedPdf } from './pdf.ts';
import { makeSamplePdf } from './samplePdf.ts';
import { Viewer } from './Viewer.tsx';

const ZOOM_STEP = 1.25;

export default function Spike() {
  const [pdf, setPdf] = useState<LoadedPdf | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [store, setStore] = useState<InkStore | null>(null);
  const [settings, setSettings] = useState<InkSettings>({
    tool: 'pen',
    color: 'purple',
    size: 1,
    mouseDraws: true,
  });
  const [side, setSide] = useState<'left' | 'right'>('right');
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [fitScale, setFitScale] = useState(1);
  const [showStats, setShowStats] = useState(true);
  const statsRef = useRef<HTMLPreElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const author = useMemo(spikeAuthor, []);
  const scale = zoom === 'fit' ? fitScale : zoom;

  const open = useCallback(async (data: Uint8Array, name: string) => {
    try {
      setError(null);
      setPdf(await loadPdf(data, name));
      setZoom('fit');
    } catch (err) {
      setError(`Could not open ${name}: ${(err as Error).message}`);
    }
  }, []);

  // One local layer per PDF, keyed by the file's fingerprint.
  useEffect(() => {
    if (!pdf) return;
    const layer = openLocalLayer(pdf.fingerprint);
    const s = new InkStore(layer.doc, author);
    const unsub = s.subscribe(rerender);
    setStore(s);
    return () => {
      unsub();
      setStore(null);
      layer.close();
    };
  }, [pdf, author]);

  // ?pdf=<url> opens a file directly; otherwise start on the sample.
  useEffect(() => {
    const url = new URLSearchParams(location.search).get('pdf');
    if (url) {
      fetch(url)
        .then((r) => r.arrayBuffer())
        .then((b) => open(new Uint8Array(b), url.split('/').pop() ?? url))
        .catch((err: Error) => setError(err.message));
    } else {
      void open(makeSamplePdf(), 'sample.pdf');
    }
  }, [open]);

  // Drop a PDF anywhere.
  useEffect(() => {
    const over = (e: DragEvent) => e.preventDefault();
    const drop = (e: DragEvent) => {
      e.preventDefault();
      const f = e.dataTransfer?.files[0];
      if (f) void f.arrayBuffer().then((b) => open(new Uint8Array(b), f.name));
    };
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }, [open]);

  const setTool = (tool: Tool) => setSettings((s) => ({ ...s, tool }));
  const setColor = (color: PenColor) => setSettings((s) => ({ ...s, color, tool: s.tool === 'eraser' ? 'pen' : s.tool }));
  const setSize = (size: Size) => setSettings((s) => ({ ...s, size }));
  const zoomBy = (k: number) => setZoom(Math.min(6, Math.max(0.25, scale * k)));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!store) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) store.undo.redo();
        else store.undo.undo();
      } else if (!mod && e.key === 'p') setTool('pen');
      else if (!mod && e.key === 'h') setTool('highlighter');
      else if (!mod && e.key === 'e') setTool('eraser');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [store]);

  const toolbar = (
    <nav className={`toolbar ${side}`} aria-label="Pen tools">
      <Btn label="Pen (P)" active={settings.tool === 'pen'} onClick={() => setTool('pen')}>
        <PenIcon />
      </Btn>
      <Btn label="Highlighter (H)" active={settings.tool === 'highlighter'} onClick={() => setTool('highlighter')}>
        <HighlighterIcon />
      </Btn>
      <Btn label="Stroke eraser (E)" active={settings.tool === 'eraser'} onClick={() => setTool('eraser')}>
        <EraserIcon />
      </Btn>
      <hr />
      {PEN_COLORS.map((c) => (
        <Btn key={c} label={c} active={settings.color === c} onClick={() => setColor(c)}>
          <span className="swatch" style={{ background: INK_RGB[c] }} />
        </Btn>
      ))}
      <hr />
      {([0, 1, 2] as const).map((sz) => (
        <Btn key={sz} label={['Fine', 'Medium', 'Broad'][sz]!} active={settings.size === sz} onClick={() => setSize(sz)}>
          <span className="dot" style={{ width: 3 + sz * 4, height: 3 + sz * 4 }} />
        </Btn>
      ))}
      <hr />
      <Btn label="Undo" disabled={!store?.undo.canUndo()} onClick={() => store?.undo.undo()}>
        <UndoIcon />
      </Btn>
      <Btn label="Redo" disabled={!store?.undo.canRedo()} onClick={() => store?.undo.redo()}>
        <UndoIcon flip />
      </Btn>
      <hr />
      <Btn label="Zoom in" onClick={() => zoomBy(ZOOM_STEP)}>+</Btn>
      <Btn label="Fit width" active={zoom === 'fit'} onClick={() => setZoom('fit')}>
        <span className="text-btn">fit</span>
      </Btn>
      <Btn label="Zoom out" onClick={() => zoomBy(1 / ZOOM_STEP)}>−</Btn>
      <div className="spacer" />
      <Btn label="Move toolbar to the other side" onClick={() => setSide((s) => (s === 'left' ? 'right' : 'left'))}>
        ⇆
      </Btn>
    </nav>
  );

  return (
    <div className={`app toolbar-${side}`}>
      <header className="bar">
        <strong>Pen spike</strong>
        <span className="muted">{pdf ? `${pdf.name} · ${pdf.sizes.length} pages` : 'no file'}</span>
        <span className="muted tabular">{store ? `${store.size} strokes` : ''}</span>
        <span className="grow" />
        <label className="check">
          <input
            type="checkbox"
            checked={settings.mouseDraws}
            onChange={(e) => setSettings((s) => ({ ...s, mouseDraws: e.target.checked }))}
          />
          mouse draws
        </label>
        <label className="check">
          <input type="checkbox" checked={showStats} onChange={(e) => setShowStats(e.target.checked)} />
          latency
        </label>
        <button className="link" onClick={() => store && store.strokes.size > 0 && store.erase([...store.strokes.keys()])}>
          clear ink
        </button>
        <button className="link" onClick={() => void open(makeSamplePdf(), 'sample.pdf')}>
          sample
        </button>
        <button className="link" onClick={() => fileRef.current?.click()}>
          open PDF…
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="application/pdf"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void f.arrayBuffer().then((b) => open(new Uint8Array(b), f.name));
            e.target.value = '';
          }}
        />
        <span className="muted">{author}</span>
      </header>
      {error && <div className="error">{error}</div>}
      <main className="stage">
        {side === 'left' && toolbar}
        {pdf && store ? (
          <Viewer
            pdf={pdf}
            store={store}
            scale={scale}
            settings={settings}
            onFitScale={setFitScale}
            statsRef={statsRef}
          />
        ) : (
          <div className="desk" />
        )}
        {side === 'right' && toolbar}
      </main>
      <pre className="latency" ref={statsRef} hidden={!showStats}>
        Draw a stroke to measure latency.
      </pre>
    </div>
  );
}

function Btn(props: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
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

const svg = { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 };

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
const UndoIcon = ({ flip }: { flip?: boolean }) => (
  <svg {...svg} style={flip ? { transform: 'scaleX(-1)' } : undefined}>
    <path d="M9 8H5V4" />
    <path d="M5 8a8 8 0 1 1 1.5 9" />
  </svg>
);
