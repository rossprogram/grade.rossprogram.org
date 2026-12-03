import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { notesOf, readNotes } from '@grade/shared';
import { useApi, type AssignmentDetail, type Feedback } from '../api.ts';
import { useLayer, useYChange } from '../grading/useLayer.ts';
import { InkStore } from '../ink/store.ts';
import { loadPdf, type LoadedPdf } from '../pdf.ts';
import { macrosFromPreamble } from '../tex.ts';
import { ErrorText, Header } from '../ui/Layout.tsx';
import { useSession } from '../ui/session.tsx';
import { TeX } from '../ui/TeX.tsx';
import { Viewer, type PinView, type ViewerControl, MAX_SCALE, MIN_SCALE } from '../Viewer.tsx';

const NO_INK = { tool: 'pen', color: 'purple', size: 1, mouseDraws: false } as const;

/**
 * A student's pages with the returned ink and pins (PLAN.md, Student view).
 * A read-only peer on the layer, so later edits by staff show live.
 */
export function StudentPages() {
  const { assignmentId, submissionId } = useParams() as { assignmentId: string; submissionId: string };
  const { me } = useSession();
  const hash = useLocation().hash;
  const a = useApi<AssignmentDetail>(`/api/assignments/${assignmentId}`);
  const fb = useApi<Feedback>(`/api/submissions/${submissionId}/feedback`);
  const conn = useLayer(submissionId, null);
  const store = useMemo(() => (conn ? new InkStore(conn.doc, me.person.id) : null), [conn?.doc, me.person.id]);
  useYChange(conn ? notesOf(conn.doc) : null);
  const macros = useMemo(() => macrosFromPreamble(a.data?.assignment.macroPreamble ?? ''), [a.data?.assignment.macroPreamble]);

  const [pdf, setPdf] = useState<LoadedPdf | null>(null);
  const [pdfError, setPdfError] = useState<Error | null>(null);
  useEffect(() => {
    let live = true;
    fetch(`/api/submissions/${submissionId}/file?which=pdf`)
      .then((r) => {
        if (!r.ok) throw new Error(`Could not load your pages (${r.status})`);
        return r.arrayBuffer();
      })
      .then((b) => loadPdf(new Uint8Array(b), 'submission.pdf'))
      .then((p) => live && setPdf(p), (e: Error) => live && setPdfError(e));
    return () => {
      live = false;
    };
  }, [submissionId]);

  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [fitScale, setFitScale] = useState(1);
  const viewer = useRef<ViewerControl | null>(null);
  const [selected, setSelected] = useState<string | null>(hash.startsWith('#note-') ? hash.slice(6) : null);

  // Letters count every pin, as on the grader's screen, so "pin c" means the same thing to both.
  const allPins = conn ? readNotes(conn.doc).filter((n) => n.anchor.kind === 'point') : [];
  const pinLetter = new Map(allPins.map((n, i) => [n.id, String.fromCharCode(97 + (i % 26))]));
  const pinned = allPins.filter((n) => n.body.trim());
  const authors = new Map((fb.data?.notes ?? []).map((n) => [n.id, n.authorName]));
  const pins: PinView[] = pinned.map((n) => {
    const p = n.anchor as { page: number; x: number; y: number };
    return { id: n.id, label: pinLetter.get(n.id)!, page: p.page, x: p.x, y: p.y, selected: n.id === selected };
  });

  // Arriving from "marked on page k": scroll to that page once pages exist.
  useEffect(() => {
    const m = /^#page-(\d+)$/.exec(hash);
    if (!pdf || !m) return;
    setTimeout(() => viewer.current?.scrollToPage(Number(m[1]) - 1), 100);
  }, [pdf, hash]);

  // Arriving from "pinned on page k": scroll to that pin once pages exist.
  useEffect(() => {
    if (!pdf || !selected) return;
    const n = pinned.find((x) => x.id === selected);
    if (n && n.anchor.kind === 'point') {
      const { page, y } = n.anchor;
      setTimeout(() => viewer.current?.scrollToPage(page, y), 100);
    }
  }, [pdf, conn?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  if (fb.error) return <ErrorText error={fb.error} />;
  const d = a.data;
  const problemLabel = new Map((d?.problems ?? []).map((p) => [p.id, p.label]));

  return (
    <div className="grading">
      <Header
        crumbs={
          d
            ? [
                { label: d.assignment.courseTitle, to: `/c/${d.assignment.courseId}` },
                { label: d.assignment.title, to: `/a/${assignmentId}` },
                { label: 'Your pages' },
              ]
            : []
        }
      />
      <div className="grading-body">
        <div className="grading-desk">
          <nav className="toolbar left" aria-label="Zoom">
            <button className="tool" aria-label="Zoom in" onClick={() => setZoom(Math.min(6, (zoom === 'fit' ? fitScale : zoom) * 1.25))}>
              +
            </button>
            <button className={`tool${zoom === 'fit' ? ' active' : ''}`} aria-label="Fit width" onClick={() => setZoom('fit')}>
              <span className="text-btn">fit</span>
            </button>
            <button className="tool" aria-label="Zoom out" onClick={() => setZoom(Math.max(0.25, (zoom === 'fit' ? fitScale : zoom) / 1.25))}>
              −
            </button>
          </nav>
          {pdf && store ? (
            <Viewer
              pdf={pdf}
              store={store}
              scale={zoom === 'fit' ? fitScale : zoom}
              settings={NO_INK}
              onFitScale={setFitScale}
              onZoom={(s) => setZoom(Math.min(MAX_SCALE, Math.max(MIN_SCALE, s)))}
              readOnly
              pins={pins}
              onPinClick={setSelected}
              controlRef={viewer}
            />
          ) : (
            <div className="desk desk-message">{pdfError ? <ErrorText error={pdfError} /> : <p className="muted">Loading your pages…</p>}</div>
          )}
        </div>
        <aside className="note-panel" aria-label="Pinned notes">
          <div className="section-label">Pinned notes</div>
          {pinned.length === 0 && <p className="muted small">No notes are pinned to the page.</p>}
          {pinned.map((n) => (
            <article
              key={n.id}
              className={`note-card${n.id === selected ? ' selected' : ''}`}
              onClick={() => {
                setSelected(n.id);
                if (n.anchor.kind === 'point') viewer.current?.scrollToPage(n.anchor.page, n.anchor.y);
              }}
            >
              <div className="note-meta">
                <span className="pin static">{pinLetter.get(n.id)}</span>
                <span className="small muted">
                  {n.anchor.kind === 'point' && n.anchor.problemId && `Problem ${problemLabel.get(n.anchor.problemId) ?? ''} · `}
                  {authors.get(n.id) ?? 'Course staff'}
                </span>
              </div>
              <TeX src={n.body} macros={macros} />
            </article>
          ))}
          <Link to={`/a/${assignmentId}`} className="strong">
            ← All feedback
          </Link>
        </aside>
      </div>
    </div>
  );
}
