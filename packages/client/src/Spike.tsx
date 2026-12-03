import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { InkSettings } from './ink/input.ts';
import { PenToolbar, usePenShortcuts } from './ink/Toolbar.tsx';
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

  const zoomBy = (k: number) => setZoom(Math.min(6, Math.max(0.25, scale * k)));

  usePenShortcuts(store, setSettings);

  const toolbar = (
    <PenToolbar
      settings={settings}
      setSettings={setSettings}
      store={store}
      side={side}
      onFlip={() => setSide((s) => (s === 'left' ? 'right' : 'left'))}
      zoom={{
        zoomIn: () => zoomBy(ZOOM_STEP),
        zoomOut: () => zoomBy(1 / ZOOM_STEP),
        fit: () => setZoom('fit'),
        isFit: zoom === 'fit',
      }}
    />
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
