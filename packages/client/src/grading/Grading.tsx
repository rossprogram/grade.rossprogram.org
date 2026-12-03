import { useTitle } from '../ui/title.ts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import * as Y from 'yjs';
import { addNote, notesOf, problemsWithInk, readNote, reviewsOf, type Anchor, type NoteView } from '@grade/shared';
import { del, post, put, useApi, type Problem, type RosterEntry } from '../api.ts';
import { day, dayTime } from '../format.ts';
import type { InkSettings } from '../ink/input.ts';
import { InkStore, newId } from '../ink/store.ts';
import { PenToolbar, usePenShortcuts } from '../ink/Toolbar.tsx';
import { loadPdf, type LoadedPdf } from '../pdf.ts';
import { macrosFromPreamble, type Macros } from '../tex.ts';
import { ErrorText } from '../ui/Layout.tsx';
import { useReadOnly } from '../ui/session.tsx';
import { MAX_SCALE, MIN_SCALE, Viewer, type BandSegment, type PinView, type RegionMark, type ViewerControl } from '../Viewer.tsx';
import { NoteEditor } from './NoteEditor.tsx';
import { ReuseList } from './ReuseList.tsx';
import { Thread } from '../ui/Thread.tsx';
import { SiteName } from '../ui/SiteName.tsx';
import { useLayer, usePresence, useYChange, type LayerConnection } from './useLayer.ts';

type GradingInfo = {
  id: string;
  version: number;
  versionCount: number;
  pageCount: number | null;
  processingState: 'pending' | 'ready' | 'failed';
  sourceKind: 'pdf' | 'tex';
  submittedAt: string;
  late: boolean;
  assignmentId: string;
  student: { id: string; name: string; email: string };
  assignment: { id: string; title: string; dueAt: string; courseId: string; courseTitle: string; macroPreamble: string };
  layer: {
    id: string;
    returnedAt: string | null;
    lastEditAt: string | null;
    claimedBy: { id: string; name: string } | null;
    stuck: { reason: string; by: string; at: string } | null;
  };
  problems: Problem[];
  queue: { submissionId: string; name: string; state: 'submitted' | 'drafted' | 'returned' }[];
  me: { id: string; name: string };
};

const ZOOM_STEP = 1.25;
const initials = (name: string) =>
  name
    .split(/[\s.@]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');

/** The grading view (mock: "Grading view (staff)"). One submission, all its problems. */
export function Grading() {
  const { submissionId } = useParams() as { submissionId: string };
  const navigate = useNavigate();
  const readOnly = useReadOnly();
  const q = useApi<GradingInfo>(`/api/submissions/${submissionId}/grading`);
  const info = q.data;
  useTitle(info ? [info.student.name || info.student.email, info.assignment.title] : ['Grading']);
  const roster = useApi<RosterEntry[]>(info ? `/api/courses/${info.assignment.courseId}/roster` : null);
  const names = useMemo(() => new Map((roster.data ?? []).map((p) => [p.personId, p.name || p.email])), [roster.data]);
  const macros = useMemo(() => macrosFromPreamble(info?.assignment.macroPreamble ?? ''), [info?.assignment.macroPreamble]);

  // By student (all problems of one submission) or by problem (one problem
  // across submissions): two views of the same layer (PLAN.md, Principles).
  const [params, setParams] = useSearchParams();
  const byProblem = params.get('by') === 'problem';
  const [problemId, setProblemIdState] = useState<string | null>(params.get('problem'));
  const setProblemId = useCallback(
    (id: string | null) => {
      setProblemIdState(id);
      setParams(
        (p) => {
          const n = new URLSearchParams(p);
          if (id) n.set('problem', id);
          else n.delete('problem');
          return n;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  useEffect(() => {
    if (info && (problemId === null || !info.problems.some((p) => p.id === problemId))) setProblemId(info.problems[0]?.id ?? null);
  }, [info, problemId, setProblemId]);
  const regions = useApi<{ problemId: string; page: number; y: number; source: 'model' | 'staff' }[]>(`/api/submissions/${submissionId}/regions`);
  const [placing, setPlacing] = useState(false);

  const presenceMe = useMemo(
    () => (info ? { id: info.me.id, name: info.me.name, problem: problemId } : null),
    [info?.me.id, info?.me.name, problemId],
  );
  const conn = useLayer(submissionId, presenceMe);
  const others = usePresence(conn);
  const store = useMemo(() => (conn && info ? new InkStore(conn.doc, info.me.id) : null), [conn?.doc, info?.me.id]);

  // The PDF, straight from storage through a presigned redirect.
  const [pdf, setPdf] = useState<LoadedPdf | null>(null);
  const [pdfError, setPdfError] = useState<Error | null>(null);
  const hasPdf = info && (info.sourceKind === 'pdf' || info.processingState === 'ready');
  useEffect(() => {
    if (!hasPdf) return;
    let live = true;
    setPdf(null);
    fetch(`/api/submissions/${submissionId}/file?which=pdf`)
      .then((r) => {
        if (!r.ok) throw new Error(`Could not load the PDF (${r.status})`);
        return r.arrayBuffer();
      })
      .then((b) => loadPdf(new Uint8Array(b), 'submission.pdf'))
      .then((p) => live && setPdf(p), (e: Error) => live && setPdfError(e));
    return () => {
      live = false;
    };
  }, [submissionId, hasPdf]);

  // Pen settings, toolbar side and zoom, as in the spike.
  const [settings, setSettings] = useState<InkSettings>({ tool: 'pen', color: 'purple', size: 1, mouseDraws: true });
  const [side, setSide] = useState<'left' | 'right'>('left');
  // The notes panel: hideable, so the page can have the width (iPad portrait). Remembered per device.
  const [panelOpen, setPanelOpenState] = useState(() => {
    const saved = localStorage.getItem('grade:notes-panel');
    return saved ? saved === 'open' : window.innerWidth >= 1000;
  });
  const setPanelOpen = useCallback((open: boolean | ((o: boolean) => boolean)) => {
    setPanelOpenState((was) => {
      const next = typeof open === 'function' ? open(was) : open;
      localStorage.setItem('grade:notes-panel', next ? 'open' : 'closed');
      return next;
    });
  }, []);
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [fitScale, setFitScale] = useState(1);
  const scale = zoom === 'fit' ? fitScale : zoom;
  usePenShortcuts(store, setSettings, true);

  // [ and ] move to the previous and next problem (ignored while typing).
  const stepProblem = useRef<(delta: number) => void>(() => {});
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '[') stepProblem.current(-1);
      else if (e.key === ']') stepProblem.current(1);
      else if (e.key === '\\') setPanelOpen((o) => !o);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Notes and review marks, live from the document.
  useYChange(conn ? notesOf(conn.doc) : null);
  useYChange(conn ? reviewsOf(conn.doc) : null);
  // Ink in a problem's region counts as feedback on it, as students see it (pen-up only, so cheap).
  const inkTick = useYChange(store?.strokes ?? null);
  const inked = useMemo(
    () => (store ? problemsWithInk(store.strokes.values(), regions.data ?? []) : new Set<string>()),
    [store, inkTick, regions.data], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const notes: (NoteView & { text: Y.Text })[] = [];
  conn &&
    notesOf(conn.doc).forEach((m, id) => {
      const n = readNote(id, m);
      if (n) notes.push({ ...n, text: m.get('body') as Y.Text });
    });
  notes.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const pinLetters = new Map(notes.filter((n) => n.anchor.kind === 'point').map((n, i) => [n.id, pinLetter(i)]));
  const reviews = conn ? reviewsOf(conn.doc) : null;

  const [selectedNote, setSelectedNote] = useState<string | null>(null);
  const [showThread, setShowThread] = useState(false);
  const [focusNote, setFocusNote] = useState<string | null>(null);
  const viewer = useRef<ViewerControl | null>(null);

  // Choosing a problem scrolls to where it starts (once per submission and problem).
  const scrolledTo = useRef('');
  useEffect(() => {
    if (!pdf || !problemId || !regions.data) return;
    const key = `${submissionId}:${problemId}`;
    const r = regions.data.find((x) => x.problemId === problemId);
    if (!r || scrolledTo.current === key) return;
    scrolledTo.current = key;
    setTimeout(() => viewer.current?.scrollToPage(r.page, r.y), 50);
  }, [pdf, problemId, regions.data, submissionId]);

  const createNote = useCallback(
    (anchor: Anchor) => {
      if (!conn || !info) return;
      const id = newId();
      addNote(conn.doc, id, { author: info.me.id, anchor });
      setSelectedNote(id);
      setFocusNote(id);
    },
    [conn, info],
  );

  const onPinAt = useCallback(
    (page: number, x: number, y: number) => {
      createNote(problemId ? { kind: 'point', page, x, y, problemId } : { kind: 'point', page, x, y });
      setSettings((s) => ({ ...s, tool: 'pen' }));
      setPanelOpen(true);
    },
    [createNote, problemId, setPanelOpen],
  );

  const onPinClick = useCallback(
    (id: string) => {
      const n = notes.find((x) => x.id === id);
      if (n?.anchor.kind === 'point' && n.anchor.problemId) setProblemId(n.anchor.problemId);
      setSelectedNote(id);
      setPanelOpen(true);
    },
    [notes, setPanelOpen],
  );

  const pins: PinView[] = notes.flatMap((n) =>
    n.anchor.kind === 'point'
      ? [{ id: n.id, label: pinLetters.get(n.id)!, page: n.anchor.page, x: n.anchor.x, y: n.anchor.y, selected: n.id === selectedNote }]
      : [],
  );

  if (q.error && !info) return <p className="page-error">{q.error.message}</p>;
  if (!info) return null;

  const idx = info.queue.findIndex((x) => x.submissionId === submissionId);
  const go = (sub: string) => navigate(`/grade/${sub}?${byProblem && problemId ? `by=problem&problem=${problemId}` : ''}`);
  const prev = idx > 0 ? info.queue[idx - 1] : undefined;
  const next = idx >= 0 && idx < info.queue.length - 1 ? info.queue[idx + 1] : undefined;
  const studentName = info.student.name || info.student.email;
  const problem = info.problems.find((p) => p.id === problemId) ?? null;
  const problemIndex = problem ? info.problems.indexOf(problem) : -1;

  const hasFeedback = (pid: string) =>
    inked.has(pid) ||
    notes.some((n) => n.body.trim() && ((n.anchor.kind === 'problem' && n.anchor.problemId === pid) || (n.anchor.kind === 'point' && n.anchor.problemId === pid)));

  // Moving on marks the problem just left as reviewed: to the next problem
  // by student, to the next student by problem.
  const prevProblem = problemIndex > 0 ? info.problems[problemIndex - 1] : undefined;
  const nextProblem = problemIndex >= 0 ? info.problems[problemIndex + 1] : undefined;
  stepProblem.current = (delta) => {
    const to = delta < 0 ? prevProblem : nextProblem;
    if (to) setProblemId(to.id);
  };

  const markReviewedAndAdvance = () => {
    if (!problem || !reviews) return;
    reviews.set(problem.id, { by: info.me.id, at: Date.now() });
    if (byProblem) {
      if (next) go(next.submissionId);
      return;
    }
    const nextProblem = info.problems[problemIndex + 1];
    if (nextProblem) setProblemId(nextProblem.id);
  };

  // Regions: start markers, the current problem's extent, and placing a start.
  const regionOf = new Map((regions.data ?? []).map((r) => [r.problemId, r]));
  const marks: RegionMark[] = info.problems.flatMap((p) => {
    const r = regionOf.get(p.id);
    return r ? [{ problemId: p.id, label: p.label, page: r.page, y: r.y, current: p.id === problemId }] : [];
  });
  const band: BandSegment[] = (() => {
    const r = problem && regionOf.get(problem.id);
    if (!r || !pdf) return [];
    const later = marks
      .filter((m) => m.page > r.page || (m.page === r.page && m.y > r.y))
      .sort((a, b) => a.page - b.page || a.y - b.y)[0];
    const endPage = later ? later.page : pdf.sizes.length - 1;
    const out: BandSegment[] = [];
    for (let pg = r.page; pg <= endPage; pg++) {
      const top = pg === r.page ? r.y : 0;
      const bottom = later && pg === later.page ? later.y : pdf.sizes[pg]!.height;
      if (bottom > top) out.push({ page: pg, top, bottom });
    }
    return out;
  })();
  const setStart = async (pid: string, page: number, y: number) => {
    await put(`/api/submissions/${submissionId}/regions/${pid}`, { page, y: Math.max(0, y) });
    regions.reload();
  };

  const editable = !readOnly && conn?.status !== 'closed';

  return (
    <div className="grading">
      <header className="grading-header">
        <nav className="crumbs" aria-label="Breadcrumbs">
          <SiteName compact />
          <span className="sep" aria-hidden="true">/</span>
          <Link to={`/c/${info.assignment.courseId}`}>{info.assignment.courseTitle}</Link>
          <span className="sep" aria-hidden="true">/</span>
          <Link to={`/a/${info.assignment.id}`}>{info.assignment.title}</Link>
          <span className="muted small">due {day(info.assignment.dueAt)}</span>
        </nav>
        <div className="student-nav">
          <button className="icon-btn" aria-label="Previous student" disabled={!prev} onClick={() => prev && go(prev.submissionId)}>
            ←
          </button>
          <div className="student-nav-label">
            <div className="strong">{studentName}</div>
            <div className="muted small tabular">
              {idx + 1} of {info.queue.length} · version {info.version}
              {info.versionCount > info.version && ` (v${info.versionCount} is newer)`} · {info.late ? 'late' : 'on time'}
            </div>
          </div>
          <button className="icon-btn" aria-label="Next student" disabled={!next} onClick={() => next && go(next.submissionId)}>
            →
          </button>
        </div>
        <div className="row compact">
          <div className="segmented" role="group" aria-label="Grade">
            <button aria-pressed={!byProblem} onClick={() => setParams((p) => (p.delete('by'), p), { replace: true })}>
              By student
            </button>
            <button aria-pressed={byProblem} onClick={() => setParams((p) => (p.set('by', 'problem'), p), { replace: true })}>
              By problem
            </button>
          </div>
          <div className="presence" aria-label={`Also here: ${others.map((o) => o.name).join(', ') || 'nobody'}`}>
            <span className="avatar me">You</span>
            {others.map((o) => (
              <span key={o.id} className="avatar" title={o.name}>
                {initials(o.name)}
              </span>
            ))}
          </div>
          <ReturnButton info={info} name={studentName.split(' ')[0]!} disabled={!editable} onDone={q.reload} />
        </div>
      </header>

      {conn?.status === 'closed' && (
        <div className="banner error" role="alert">
          The server refused a change ({conn.closeReason}). Your other work is saved. <button className="link" onClick={() => location.reload()}>Reload</button>
        </div>
      )}
      {conn?.status === 'offline' && <div className="banner">Reconnecting… your ink stays here and syncs when the connection returns.</div>}
      {info.layer.returnedAt && (
        <div className="banner">Returned {dayTime(info.layer.returnedAt)}. Changes now show to {studentName} as you make them.</div>
      )}

      <div className={`grading-body${panelOpen ? ' panel-open' : ''}`}>
        <nav className="problem-rail" aria-label="Problems">
          {info.problems.map((p) => {
            const fb = hasFeedback(p.id);
            const rev = reviews?.has(p.id);
            const state = fb ? 'has feedback' : rev ? 'reviewed' : 'not reviewed';
            return (
              <button
                key={p.id}
                className={`square${fb ? ' feedback' : rev ? ' reviewed' : ''}${p.id === problemId ? ' current' : ''}`}
                aria-label={`Problem ${p.label}, ${state}${p.id === problemId ? ', current' : ''}`}
                aria-current={p.id === problemId}
                onClick={() => setProblemId(p.id)}
              >
                {p.label}
              </button>
            );
          })}
        </nav>

        <div className={`grading-desk toolbar-${side}`}>
          {editable && (
            <PenToolbar
              settings={settings}
              setSettings={setSettings}
              store={store}
              side={side}
              onFlip={() => setSide((s) => (s === 'left' ? 'right' : 'left'))}
              pin
              zoom={{
                zoomIn: () => setZoom(Math.min(6, scale * ZOOM_STEP)),
                zoomOut: () => setZoom(Math.max(0.25, scale / ZOOM_STEP)),
                fit: () => setZoom('fit'),
                isFit: zoom === 'fit',
              }}
            />
          )}
          {pdf && store ? (
            <Viewer
              pdf={pdf}
              store={store}
              scale={scale}
              // While placing a start, a tap places it and must not also leave ink.
              settings={placing ? { ...settings, tool: 'pin' } : settings}
              onFitScale={setFitScale}
              onZoom={(s) => setZoom(Math.min(MAX_SCALE, Math.max(MIN_SCALE, s)))}
              readOnly={!editable}
              pins={pins}
              onPinAt={onPinAt}
              onPinClick={onPinClick}
              controlRef={viewer}
              regionMarks={marks}
              band={band}
              onMarkMove={editable ? (pid, page, y) => void setStart(pid, page, y) : undefined}
              onPlaceAt={
                placing && problem
                  ? (page, y) => {
                      setPlacing(false);
                      void setStart(problem.id, page, y);
                    }
                  : null
              }
            />
          ) : (
            <div className="desk desk-message">
              {pdfError ? (
                <ErrorText error={pdfError} />
              ) : !hasPdf ? (
                <p>{info.processingState === 'failed' ? 'This file could not be processed.' : 'The TeX source is compiling. Notes work already.'}</p>
              ) : (
                <p className="muted">Loading pages…</p>
              )}
            </div>
          )}
        </div>

        <button className="panel-tab" aria-expanded={panelOpen} aria-controls="note-panel" onClick={() => setPanelOpen((o) => !o)} title="Show or hide notes (\)">
          <span>Notes{problem ? ` · Problem ${problem.label}` : ''}</span>
        </button>
        <aside id="note-panel" className="note-panel" hidden={!panelOpen} aria-label={showThread ? 'Thread' : 'Notes'}>
          <button className="link small panel-hide" aria-expanded={true} aria-controls="note-panel" onClick={() => setPanelOpen(false)} title="Hide notes (\)">
            Hide notes ›
          </button>
          {showThread ? (
            <>
              <button className="link align-start" onClick={() => setShowThread(false)}>
                ← Notes
              </button>
              <Thread assignmentId={info.assignment.id} student={info.student.id} studentName={studentName} macros={macros} compact />
            </>
          ) : (
          <>
          {problem ? (
            <div className="panel-head">
              <div>
                <div className="label">Problem</div>
                <div className="numeral">{problem.label}</div>
              </div>
              {editable &&
                (reviews?.has(problem.id) ? (
                  <div className="stack tight right">
                    <span className="small muted">Reviewed{namesOf(reviews.get(problem.id) as { by: string }, names, info.me)}</span>
                    <button className="link small" onClick={() => reviews.delete(problem.id)}>
                      Unmark
                    </button>
                  </div>
                ) : (
                  <button className="button secondary" onClick={markReviewedAndAdvance}>
                    Mark reviewed →
                  </button>
                ))}
            </div>
          ) : (
            <div className="panel-head">
              <div className="numeral small-numeral">Notes</div>
            </div>
          )}
          {problem && info.problems.length > 1 && (
            <div className="problem-step" role="group" aria-label="Move between problems">
              <button
                className="button secondary small-button"
                disabled={!prevProblem}
                onClick={() => stepProblem.current(-1)}
                aria-keyshortcuts="["
                title="Previous problem ( [ )"
              >
                ← Previous problem
              </button>
              <button
                className="button secondary small-button"
                disabled={!nextProblem}
                onClick={() => stepProblem.current(1)}
                aria-keyshortcuts="]"
                title="Next problem ( ] )"
              >
                Next problem →
              </button>
              <span className="hint">
                <kbd>[</kbd> <kbd>]</kbd>
              </span>
            </div>
          )}

          {problem && editable && pdf && (
            <div className="row compact small region-line">
              {placing ? (
                <>
                  <span className="strong">Tap the page where problem {problem.label} starts.</span>
                  <button className="link" onClick={() => setPlacing(false)}>
                    Cancel
                  </button>
                </>
              ) : regionOf.has(problem.id) ? (
                <>
                  <span className="muted">
                    Starts on page {regionOf.get(problem.id)!.page + 1}
                    {regionOf.get(problem.id)!.source === 'model' ? ', found automatically' : ''}; drag its tab to adjust.
                  </span>
                  <button className="link" onClick={() => setPlacing(true)}>
                    Place again
                  </button>
                  <button className="link" onClick={() => void del(`/api/submissions/${submissionId}/regions/${problem.id}`).then(regions.reload)}>
                    Clear
                  </button>
                </>
              ) : (
                <button className="link" onClick={() => setPlacing(true)}>
                  Mark where problem {problem.label} starts
                </button>
              )}
            </div>
          )}
          {problem && (
            <NoteSection
              title={`Problem ${problem.label}`}
              notes={notes.filter((n) => (n.anchor.kind === 'problem' || n.anchor.kind === 'point') && n.anchor.problemId === problem.id)}
              {...{ conn, names, macros, pinLetters, selectedNote, focusNote, editable, me: info.me }}
              onSelect={(n) => {
                setSelectedNote(n.id);
                if (n.anchor.kind === 'point') viewer.current?.scrollToPage(n.anchor.page, n.anchor.y);
              }}
              onAdd={() => createNote({ kind: 'problem', problemId: problem.id })}
              addLabel={`Note on problem ${problem.label}`}
            />
          )}
          {problem && editable && (
            <ReuseList
              assignmentId={info.assignment.id}
              problem={problem}
              macros={macros}
              exclude={notes.filter((n) => n.anchor.kind === 'problem' && n.anchor.problemId === problem.id).map((n) => n.body.trim())}
              onUse={(body) => {
                if (!conn) return;
                const id = newId();
                addNote(conn.doc, id, { author: info.me.id, anchor: { kind: 'problem', problemId: problem.id }, body });
                setSelectedNote(id);
              }}
            />
          )}
          <NoteSection
            title="Whole submission"
            notes={notes.filter((n) => n.anchor.kind === 'submission' || (n.anchor.kind === 'point' && !n.anchor.problemId))}
            {...{ conn, names, macros, pinLetters, selectedNote, focusNote, editable, me: info.me }}
            onSelect={(n) => {
              setSelectedNote(n.id);
              if (n.anchor.kind === 'point') viewer.current?.scrollToPage(n.anchor.page, n.anchor.y);
            }}
            onAdd={() => createNote({ kind: 'submission' })}
            addLabel="General note"
          />
          {editable && <p className="hint">Pin a note to a spot with the square tool (N), then tap the page.</p>}
          </>
          )}

          <footer className="panel-foot">
            {!showThread && (
              <button className="link strong" onClick={() => setShowThread(true)}>
                Thread with {studentName.split(' ')[0]} →
              </button>
            )}
            <Claim info={info} editable={editable} onDone={q.reload} />
            <Stuck info={info} editable={editable} onDone={q.reload} />
          </footer>
        </aside>
      </div>
    </div>
  );
}

function namesOf(review: { by: string } | undefined, names: Map<string, string>, me: { id: string }) {
  if (!review) return '';
  return review.by === me.id ? ' by you' : ` by ${names.get(review.by) ?? 'staff'}`;
}

const pinLetter = (i: number) => (i < 26 ? String.fromCharCode(97 + i) : `${String.fromCharCode(97 + Math.floor(i / 26) - 1)}${String.fromCharCode(97 + (i % 26))}`);

function NoteSection(props: {
  title: string;
  notes: (NoteView & { text: Y.Text })[];
  conn: LayerConnection | null;
  names: Map<string, string>;
  macros: Macros;
  pinLetters: Map<string, string>;
  selectedNote: string | null;
  focusNote: string | null;
  editable: boolean;
  me: { id: string };
  onSelect(n: NoteView): void;
  onAdd(): void;
  addLabel: string;
}) {
  return (
    <section className="note-section">
      <div className="section-label">{props.title}</div>
      {props.notes.map((n) => (
        <NoteCard key={n.id} note={n} {...props} />
      ))}
      {props.editable && (
        <button className="link add-note" onClick={props.onAdd}>
          + {props.addLabel}
        </button>
      )}
    </section>
  );
}

function NoteCard(props: {
  note: NoteView & { text: Y.Text };
  conn: LayerConnection | null;
  names: Map<string, string>;
  macros: Macros;
  pinLetters: Map<string, string>;
  selectedNote: string | null;
  focusNote: string | null;
  editable: boolean;
  me: { id: string };
  onSelect(n: NoteView): void;
}) {
  const { note, conn } = props;
  const ref = useRef<HTMLElement>(null);
  const [confirming, setConfirming] = useState(false);
  const selected = props.selectedNote === note.id;
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selected]);
  const letter = props.pinLetters.get(note.id);
  const author = note.author === props.me.id ? 'You' : (props.names.get(note.author) ?? 'Staff');
  const remove = () => {
    if (!conn) return;
    if (note.body.trim() && !confirming) return setConfirming(true);
    notesOf(conn.doc).delete(note.id);
  };
  return (
    <article ref={ref} className={`note-card${selected ? ' selected' : ''}`} onClick={() => props.onSelect(note)}>
      <div className="note-meta">
        {letter && <span className="pin static">{letter}</span>}
        <span className="small muted">
          {note.anchor.kind === 'point' ? `Pinned on page ${note.anchor.page + 1} · ` : ''}
          {author}
        </span>
        {props.editable && (
          <button className="link small" onClick={(e) => (e.stopPropagation(), remove())} onBlur={() => setConfirming(false)}>
            {confirming ? 'Delete this note?' : 'Delete'}
          </button>
        )}
      </div>
      {props.editable && conn ? (
        <NoteEditor text={note.text} awareness={conn.provider.awareness} macros={props.macros} autoFocus={props.focusNote === note.id} />
      ) : (
        <div className="note-editor">
          <ReadOnlyNote text={note.text} macros={props.macros} />
        </div>
      )}
    </article>
  );
}

/** Read-only staff (viewing as someone): the source, not an editor. */
function ReadOnlyNote({ text }: { text: Y.Text; macros: Macros }) {
  const [src, setSrc] = useState(text.toString());
  useEffect(() => {
    const fn = () => setSrc(text.toString());
    text.observe(fn);
    return () => text.unobserve(fn);
  }, [text]);
  return <pre className="tex-source">{src}</pre>;
}

function ReturnButton({ info, name, disabled, onDone }: { info: GradingInfo; name: string; disabled: boolean; onDone(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  if (info.layer.returnedAt) return <span className="returned-tag" role="status">Returned</span>;
  return (
    <>
      <button
        className="button accent"
        disabled={busy || disabled}
        onClick={async () => {
          setBusy(true);
          try {
            await post(`/api/submissions/${info.id}/return`);
            onDone();
          } catch (err) {
            setError(err as Error);
          } finally {
            setBusy(false);
          }
        }}
      >
        Return to {name}
      </button>
      <ErrorText error={error} />
    </>
  );
}

function Claim({ info, editable, onDone }: { info: GradingInfo; editable: boolean; onDone(): void }) {
  const c = info.layer.claimedBy;
  if (!c) return <span className="small muted">No grader yet: whoever writes first becomes the grader.</span>;
  if (c.id === info.me.id) return <span className="small muted">You’re the grader.</span>;
  return (
    <span className="small">
      Grader: {c.name}.{' '}
      {editable && (
        <button className="link" onClick={() => void post(`/api/submissions/${info.id}/claim`).then(onDone)}>
          Take over
        </button>
      )}
    </span>
  );
}

function Stuck({ info, editable, onDone }: { info: GradingInfo; editable: boolean; onDone(): void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const set = async (r: string | null) => {
    await post(`/api/submissions/${info.id}/stuck`, { reason: r });
    setOpen(false);
    setReason('');
    onDone();
  };
  if (info.layer.stuck) {
    return (
      <div className="stuck">
        <span className="small">
          <b>Stuck</b> ({info.layer.stuck.by}): {info.layer.stuck.reason}
        </span>
        {editable && (
          <button className="link small" onClick={() => void set(null)}>
            Clear
          </button>
        )}
      </div>
    );
  }
  if (!editable) return null;
  if (!open) {
    return (
      <button className="button secondary small-button" onClick={() => setOpen(true)}>
        I’m stuck
      </button>
    );
  }
  return (
    <form
      className="row compact"
      onSubmit={(e) => {
        e.preventDefault();
        if (reason.trim()) void set(reason.trim());
      }}
    >
      <input autoFocus placeholder="What’s the question?" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Why you’re stuck" />
      <button className="button small-button">Flag</button>
      <button type="button" className="link small" onClick={() => setOpen(false)}>
        Cancel
      </button>
    </form>
  );
}
