import { useEffect, useMemo, useRef, useState, type DragEvent, type SubmitEvent } from 'react';
import { Link, useParams } from 'react-router';
import { isStaffRole, patch, post, useApi, type AssignmentDetail, type Feedback, type Submission } from '../api.ts';
import { bytes, day, dayTime, plural, short, toLocalInput } from '../format.ts';
import { kindOf, submitFile, uploadProblemSet } from '../upload.ts';
import { ErrorText, Page } from '../ui/Layout.tsx';
import { useReadOnly } from '../ui/session.tsx';
import { labelsFrom, ProblemLabels } from './ProblemLabels.tsx';
import { FeedbackList, ProblemSquares } from './StudentFeedback.tsx';
import { macrosFromPreamble } from '../tex.ts';

export function Assignment() {
  const { assignmentId } = useParams();
  const q = useApi<AssignmentDetail>(`/api/assignments/${assignmentId}`);
  const d = q.data;

  // Poll while a fresh upload is being processed.
  const pending = d && [...(d.versions ?? []), ...(d.students ?? []).map((s) => s.latest)].some(
    (s) => s?.processingState === 'pending' && s.sourceKind === 'pdf',
  );
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(q.reload, 1500);
    return () => clearInterval(t);
  }, [pending, q.reload]);

  if (q.error && !d) return <Page><ErrorText error={q.error} /></Page>;
  if (!d) return null;
  const a = d.assignment;
  const crumbs = [{ label: a.courseTitle, to: `/c/${a.courseId}` }, { label: a.title }];
  return (
    <Page crumbs={crumbs}>
      {isStaffRole(d.role, d.superuser) ? <StaffView d={d} reload={q.reload} /> : <StudentView d={d} reload={q.reload} />}
    </Page>
  );
}

function ProblemSetLink({ d }: { d: AssignmentDetail }) {
  if (!d.assignment.hasProblemSet) return null;
  return (
    <a href={`/api/assignments/${d.assignment.id}/problem-set`} target="_blank" rel="noreferrer">
      Problem set PDF
    </a>
  );
}

// ── Student ─────────────────────────────────────────────────────────────

function StudentView({ d, reload }: { d: AssignmentDetail; reload: () => void }) {
  const a = d.assignment;
  const versions = d.versions ?? [];
  const latest = versions[0];
  // Feedback shown: the latest returned version, or one the student picks.
  const [picked, setPicked] = useState<string | null>(null);
  const shown = versions.find((v) => v.id === picked) ?? versions.find((v) => v.returnedAt);
  const feedback = useApi<Feedback>(shown ? `/api/submissions/${shown.id}/feedback` : null);
  const macros = useMemo(() => macrosFromPreamble(a.macroPreamble), [a.macroPreamble]);
  const waiting = latest && !latest.returnedAt && shown && shown.id !== latest.id;

  return (
    <>
      <section className="hero">
        <div>
          <h1 className="display xl">{a.title}</h1>
          <p className="muted">
            Due {dayTime(a.dueAt)}
            {latest && ` · you submitted ${day(latest.submittedAt)}`}
            {shown?.returnedAt && ` · feedback returned ${day(shown.returnedAt)}`}
            {d.assignment.hasProblemSet && ' · '}
            <ProblemSetLink d={d} />
          </p>
        </div>
        {d.problems.length > 0 && <ProblemSquares problems={d.problems} squares={shown?.squares ?? null} />}
      </section>

      <div className="two-col">
        <section className="main-col stack">
          {waiting && <p className="muted">Feedback on version {latest!.version} isn’t back yet. Below is the feedback on version {shown!.version}.</p>}
          {shown && feedback.data && (
            <FeedbackList
              version={shown}
              feedback={feedback.data}
              problems={d.problems}
              macros={macros}
              pagesHref={`/a/${a.id}/pages/${shown.id}`}
            />
          )}
          <div>
            <div className="section-label">Your submissions</div>
            {versions.length === 0 ? (
              <p className="muted pad">Nothing submitted yet.</p>
            ) : (
              <ol className="rows">
                {versions.map((s) => (
                  <li key={s.id} className="row-item">
                    <span className="row-title">Version {s.version}</span>
                    <span className="muted">
                      {s.originalName} · {bytes(s.byteSize)}
                      {s.pageCount !== null && ` · ${plural(s.pageCount, 'page')}`}
                    </span>
                    <span className="row-status">
                      {dayTime(s.submittedAt)}
                      {s.late && <span className="badge">Late</span>}
                    </span>
                    <SubmissionState s={s} student />
                    <span className="row compact">
                      <FileLinks s={s} />
                      {s.returnedAt && s.id !== shown?.id && (
                        <button className="link" onClick={() => setPicked(s.id)}>
                          Feedback
                        </button>
                      )}
                      {s.returnedAt && s.id === shown?.id && <span className="state-tag returned">Feedback shown</span>}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </section>
        <aside className="side-col">
          <SubmitBox assignmentId={a.id} again={versions.length > 0} maxBytes={d.maxUploadBytes} onDone={reload} />
        </aside>
      </div>
    </>
  );
}

function SubmissionState({ s, student }: { s: Submission; student?: boolean }) {
  if (s.processingState === 'failed') {
    return (
      <span className="state failed">
        {s.processingError ?? 'This file could not be processed.'}
        {student && ' Your submission is still received; you can also upload a different file.'}
      </span>
    );
  }
  if (s.processingState === 'pending') {
    return <span className="state">{s.sourceKind === 'tex' ? 'TeX received. Compiling is coming soon.' : 'Processing…'}</span>;
  }
  return null;
}

function FileLinks({ s }: { s: Submission }) {
  const hasPdf = s.sourceKind === 'pdf' || s.processingState === 'ready';
  return (
    <span className="row compact">
      {hasPdf && (
        <a href={`/api/submissions/${s.id}/file?which=pdf`} target="_blank" rel="noreferrer">
          PDF
        </a>
      )}
      {s.sourceKind === 'tex' && (
        <a href={`/api/submissions/${s.id}/file?which=source`} target="_blank" rel="noreferrer">
          .tex
        </a>
      )}
    </span>
  );
}

function SubmitBox(props: { assignmentId: string; again: boolean; maxBytes: number; onDone: () => void }) {
  const readOnly = useReadOnly();
  const input = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [over, setOver] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  const send = async (file: File) => {
    setError(null);
    setDone(null);
    if (!kindOf(file)) return setError(new Error('Choose a PDF or a .tex file.'));
    if (file.size > props.maxBytes) return setError(new Error(`That file is ${bytes(file.size)}; the limit is ${bytes(props.maxBytes)}.`));
    try {
      setProgress(0);
      await submitFile(props.assignmentId, file, setProgress);
      setDone(file.name);
      props.onDone();
    } catch (err) {
      setError(err as Error);
    } finally {
      setProgress(null);
    }
  };

  if (readOnly) return <p className="hint">Submitting is off while you view as someone else.</p>;

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const f = e.dataTransfer.files[0];
    if (f) void send(f);
  };

  return (
    <section
      className={`drop${over ? ' over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
    >
      <div className="drop-title">{props.again ? 'Submit again' : 'Submit'}</div>
      <p className="muted small">
        Drop one PDF or .tex file with the whole set. You can resubmit at any time, including after the due date.
      </p>
      <input
        ref={input}
        type="file"
        accept=".pdf,.tex,application/pdf"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void send(f);
        }}
      />
      {progress === null ? (
        <button className="button" onClick={() => input.current?.click()}>
          Choose a file
        </button>
      ) : (
        <progress value={progress} max={1} aria-label="Upload progress" />
      )}
      {done && <p className="small">Received {done}.</p>}
      <ErrorText error={error} />
    </section>
  );
}

// ── Staff ───────────────────────────────────────────────────────────────

function StaffView({ d, reload }: { d: AssignmentDetail; reload: () => void }) {
  const a = d.assignment;
  const students = d.students ?? [];
  const submitted = students.filter((s) => s.latest).length;
  const late = students.filter((s) => s.latest?.late).length;
  const failed = students.filter((s) => s.latest?.processingState === 'failed').length;
  const readOnly = useReadOnly();
  const instructor = (d.superuser || d.role === 'instructor') && !readOnly;
  const [editing, setEditing] = useState(false);
  const drafted = students.filter((s) => s.latest?.layer?.state === 'drafted').length;
  const [returning, setReturning] = useState(false);
  const [returnError, setReturnError] = useState<Error | null>(null);
  const returnAll = async () => {
    setReturning(true);
    setReturnError(null);
    try {
      await post(`/api/assignments/${a.id}/return-all`);
      reload();
    } catch (err) {
      setReturnError(err as Error);
    } finally {
      setReturning(false);
    }
  };

  return (
    <>
      <section className="hero">
        <div>
          <h1 className="display xl">{a.title}</h1>
          <p className="muted">
            Due {dayTime(a.dueAt)} · {plural(d.problems.length, 'problem')}
            {a.hasProblemSet && ' · '}
            <ProblemSetLink d={d} />
          </p>
        </div>
        <div className="stats">
          <Stat n={submitted} label="submitted" />
          <Stat n={students.length - submitted} label="not yet" />
          <Stat n={late} label="late" />
          {failed > 0 && <Stat n={failed} label="unreadable" />}
        </div>
      </section>

      <div className="row toolbar-row">
        {!readOnly && drafted > 0 && (
          <button className="button accent" disabled={returning} onClick={returnAll}>
            Return all drafts ({drafted})
          </button>
        )}
        <a className="button secondary" href={`/api/assignments/${a.id}/export.zip`}>
          Download all (zip)
        </a>
        {instructor && (
          <button className="button secondary" onClick={() => setEditing((x) => !x)} aria-expanded={editing}>
            {editing ? 'Close' : 'Edit set'}
          </button>
        )}
      </div>
      <ErrorText error={returnError} />
      {editing && (
        <EditAssignment
          d={d}
          onDone={() => {
            setEditing(false);
            reload();
          }}
        />
      )}

      <section>
        <div className="section-label">Students</div>
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Student</th>
              <th scope="col">Submitted</th>
              <th scope="col" className="num">
                Version
              </th>
              <th scope="col" className="num">
                Pages
              </th>
              <th scope="col">Feedback</th>
              <th scope="col">Files</th>
            </tr>
          </thead>
          <tbody>
            {students.map((s) => (
              <tr key={s.personId}>
                <th scope="row">
                  {s.name || s.email}
                  {s.name && <div className="muted small">{s.email}</div>}
                </th>
                <td>
                  {s.latest ? (
                    <>
                      {short(s.latest.submittedAt)}
                      {s.latest.late && <span className="badge">Late</span>}
                      <div>
                        <SubmissionState s={s.latest} />
                      </div>
                    </>
                  ) : (
                    <span className="muted">Not submitted</span>
                  )}
                </td>
                <td className="num">{s.latest ? s.latest.version : ''}</td>
                <td className="num">{s.latest?.pageCount ?? ''}</td>
                <td>{s.latest && <LayerCell s={s.latest} />}</td>
                <td>{s.latest && <FileLinks s={s.latest} />}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {students.length === 0 && <p className="muted pad">No students on the roster yet.</p>}
      </section>
    </>
  );
}

const STATE_LABEL = { submitted: 'Not started', drafted: 'Draft', returned: 'Returned' } as const;

function LayerCell({ s }: { s: Submission }) {
  const state = s.layer?.state ?? 'submitted';
  return (
    <div className="stack tight">
      <span>
        <Link to={`/grade/${s.id}`} className="strong">
          {state === 'submitted' ? 'Grade' : state === 'drafted' ? 'Continue' : 'Open'}
        </Link>{' '}
        <span className={`state-tag ${state}`}>{STATE_LABEL[state]}</span>
      </span>
      {s.layer?.claimedBy && <span className="small muted">{s.layer.claimedBy}</span>}
      {s.layer?.stuck && <span className="small stuck-text">Stuck: {s.layer.stuck}</span>}
    </div>
  );
}

function Stat({ n, label }: { n: number; label: string }) {
  return (
    <div className="stat">
      <span className="stat-n">{n}</span>
      <span className="label">{label}</span>
    </div>
  );
}

function EditAssignment({ d, onDone }: { d: AssignmentDetail; onDone: () => void }) {
  const a = d.assignment;
  const [title, setTitle] = useState(a.title);
  const [due, setDue] = useState(toLocalInput(new Date(a.dueAt)));
  const [labels, setLabels] = useState(d.problems.map((p) => p.label).join(', '));
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<Error | null>(null);

  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await patch(`/api/assignments/${a.id}`, { title, dueAt: new Date(due).toISOString(), problems: labelsFrom(labels) });
      if (file) {
        setProgress(0);
        await uploadProblemSet(a.id, file, setProgress);
      }
      onDone();
    } catch (err) {
      setError(err as Error);
      setProgress(null);
    }
  };

  return (
    <form className="stack narrow edit-box" onSubmit={save}>
      <label className="field">
        <span className="label">Title</span>
        <input required value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label className="field">
        <span className="label">Due</span>
        <input type="datetime-local" required value={due} onChange={(e) => setDue(e.target.value)} />
      </label>
      <ProblemLabels value={labels} onChange={setLabels} />
      <label className="field">
        <span className="label">{a.hasProblemSet ? 'Replace problem set PDF' : 'Problem set PDF (optional)'}</span>
        <input type="file" accept="application/pdf,.pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </label>
      {progress !== null && <progress value={progress} max={1} />}
      <ErrorText error={error} />
      <div>
        <button className="button">Save</button>
      </div>
    </form>
  );
}
