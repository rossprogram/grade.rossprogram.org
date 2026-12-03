import { useState } from 'react';
import { Link } from 'react-router';
import { patch, post, useApi, type AssignmentDetail } from '../api.ts';
import { dayTime, plural, short } from '../format.ts';
import { ErrorText } from '../ui/Layout.tsx';
import { useReadOnly } from '../ui/session.tsx';
import { EditAssignment } from './EditAssignment.tsx';

type Cell = 'feedback' | 'reviewed' | 'none';

type ProgressRow = {
  personId: string;
  name: string;
  submissionId: string | null;
  version?: number;
  late?: boolean;
  processingState?: 'pending' | 'ready' | 'failed';
  state: 'not-submitted' | 'submitted' | 'drafted' | 'returned';
  idleDays?: number | null;
  grader?: string | null;
  cells: Record<string, Cell>;
  attention: { reason: string; detail: string }[];
};

type Progress = {
  students: ProgressRow[];
  counts: {
    students: number;
    submitted: number;
    returned: number;
    drafted: number;
    notStarted: number;
    attention: number;
    oldestWaitingDays: number | null;
  };
  graders: { name: string; returned: number; drafted: number }[];
};

export type AttentionItem = {
  reason: string;
  detail: string;
  since: string;
  courseTitle: string;
  assignmentId: string;
  assignmentTitle: string;
  studentName: string;
  submissionId: string | null;
};

function statusOf(r: ProgressRow): string {
  if (r.state === 'not-submitted') return 'Not submitted';
  if (r.attention.some((a) => a.reason === 'stuck')) return 'Grader is stuck';
  if (r.processingState === 'failed') return 'Unreadable file';
  if (r.attention.some((a) => a.reason === 'resubmitted')) return `Resubmitted (v${r.version})`;
  if (r.state === 'returned') return 'Returned';
  if (r.state === 'drafted') return r.idleDays ? `Drafted, idle ${plural(r.idleDays, 'day')}` : 'Drafted';
  return 'Not started';
}

/** Instructor view per assignment (mock: "Progress grid"; PLAN.md, Progress). */
export function StaffView({ d, reload }: { d: AssignmentDetail; reload: () => void }) {
  const a = d.assignment;
  const q = useApi<Progress>(`/api/assignments/${a.id}/progress`);
  const readOnly = useReadOnly();
  const instructor = (d.superuser || d.role === 'instructor') && !readOnly;
  const [editing, setEditing] = useState(false);
  const [returning, setReturning] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const p = q.data;

  const returnAll = async () => {
    setReturning(true);
    setError(null);
    try {
      await post(`/api/assignments/${a.id}/return-all`);
      q.reload();
    } catch (err) {
      setError(err as Error);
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
            <ProblemSetStatus a={a} />
          </p>
        </div>
        <div className="row">
          {!readOnly && p && p.counts.drafted > 0 && (
            <button className="button accent" disabled={returning} onClick={returnAll}>
              Return all {plural(p.counts.drafted, 'draft')}
            </button>
          )}
          <a className="button secondary" href={`/api/assignments/${a.id}/export.zip`}>
            Download all
          </a>
          {instructor && (
            <button className="button secondary" onClick={() => setEditing((x) => !x)} aria-expanded={editing}>
              {editing ? 'Close' : 'Edit set'}
            </button>
          )}
        </div>
      </section>
      <ErrorText error={error ?? q.error} />
      {instructor && d.proposedProblems && (
        <div className="proposal" role="status">
          <span>
            Problems found in the problem set PDF: <b>{d.proposedProblems.join(', ')}</b>
            {d.problems.length > 0 && <span className="muted"> (now {d.problems.map((p) => p.label).join(', ')})</span>}
          </span>
          <span className="row compact">
            <button className="button small-button" onClick={() => void patch(`/api/assignments/${a.id}`, { problems: d.proposedProblems }).then(reload)}>
              Use these
            </button>
            <button className="link" onClick={() => void patch(`/api/assignments/${a.id}`, { dismissProposal: true }).then(reload)}>
              Dismiss
            </button>
          </span>
        </div>
      )}
      {editing && (
        <EditAssignment
          d={d}
          onDone={() => {
            setEditing(false);
            reload();
            q.reload();
          }}
        />
      )}

      {p && (
        <section className="big-stats">
          <BigStat n={p.counts.submitted} of={p.counts.students} label="Submitted" />
          <BigStat n={p.counts.returned} label="Returned" />
          <BigStat n={p.counts.drafted} label="Drafted" />
          <BigStat n={p.counts.notStarted} label="Not started" />
          <BigStat n={p.counts.attention} label="Need attention" accent={p.counts.attention > 0} />
          {p.counts.oldestWaitingDays !== null && <BigStat n={p.counts.oldestWaitingDays} unit="days" label="Oldest waiting" />}
        </section>
      )}

      {p && (
        <div className="two-col">
          <section className="main-col grid-scroll">
            <table className="table progress-grid">
              <thead>
                <tr>
                  <th scope="col">Student</th>
                  <th scope="col">
                    <div className="grid-cells" aria-label="Problems">
                      {d.problems.map((pr) => (
                        <span key={pr.id} className="grid-head">
                          {pr.label}
                        </span>
                      ))}
                    </div>
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">Grader</th>
                </tr>
              </thead>
              <tbody>
                {p.students.map((r) => {
                  const counts = Object.values(r.cells);
                  const summary =
                    r.state === 'not-submitted'
                      ? 'not submitted'
                      : `${counts.filter((c) => c === 'feedback').length} with feedback, ${counts.filter((c) => c === 'reviewed').length} reviewed without comments, of ${d.problems.length} problems`;
                  return (
                    <tr key={r.personId}>
                      <th scope="row">
                        {r.submissionId ? <Link to={`/grade/${r.submissionId}`}>{r.name}</Link> : r.name}
                        {r.late && <span className="badge">Late</span>}
                      </th>
                      <td>
                        <div className="grid-cells" role="img" aria-label={summary}>
                          {d.problems.map((pr) => {
                            const c = r.cells[pr.id];
                            const cls = r.state === 'not-submitted' ? ' off' : c === 'feedback' ? ' feedback' : c === 'reviewed' ? ' reviewed' : '';
                            return <span key={pr.id} className={`cell${cls}`} />;
                          })}
                        </div>
                      </td>
                      <td className={r.attention.length ? 'strong' : r.state === 'not-submitted' ? 'muted' : ''}>{statusOf(r)}</td>
                      <td className="muted">{r.grader ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="legend grid-legend">
              <span>
                <span className="key feedback" /> Has feedback
              </span>
              <span>
                <span className="key reviewed" /> Reviewed, no comments
              </span>
              <span>
                <span className="key" /> Not yet reviewed
              </span>
              <span>
                <span className="key off" /> Not submitted
              </span>
            </div>
          </section>

          <aside className="side-col">
            <section>
              <div className="section-label">Needs attention</div>
              {p.students.every((r) => r.attention.length === 0) ? (
                <p className="muted small pad">Nothing waiting on anyone.</p>
              ) : (
                <ul className="rows attention-list">
                  {p.students.flatMap((r) =>
                    r.attention.map((x, i) => (
                      <li key={`${r.personId}-${i}`}>
                        {r.submissionId ? (
                          <Link to={`/grade/${r.submissionId}`} className="strong">
                            {r.name}
                          </Link>
                        ) : (
                          <span className="strong">{r.name}</span>
                        )}
                        <br />
                        <span className="muted">{x.detail}</span>
                      </li>
                    )),
                  )}
                </ul>
              )}
            </section>
            {p.graders.length > 0 && (
              <section>
                <div className="section-label">Graders, this set</div>
                <table className="table graders">
                  <thead>
                    <tr>
                      <th scope="col">Name</th>
                      <th scope="col" className="num">
                        Returned
                      </th>
                      <th scope="col" className="num">
                        Drafted
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.graders.map((g) => (
                      <tr key={g.name}>
                        <th scope="row">{g.name}</th>
                        <td className="num big-num">{g.returned}</td>
                        <td className="num big-num">{g.drafted}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}
          </aside>
        </div>
      )}
    </>
  );
}

/** The problem set for staff: its PDF, its TeX source, or how its compile went. */
function ProblemSetStatus({ a }: { a: AssignmentDetail['assignment'] }) {
  const parts = [];
  if (a.hasProblemSet) {
    parts.push(
      <a key="pdf" href={`/api/assignments/${a.id}/problem-set`} target="_blank" rel="noreferrer">
        Problem set PDF
      </a>,
    );
  }
  if (a.problemSetState === 'compiling') parts.push(<span key="c">Problem set compiling…</span>);
  if (a.problemSetState === 'failed') {
    parts.push(
      <span key="f" className="stuck-text">
        Problem set didn’t compile:{' '}
        <a href={`/api/assignments/${a.id}/problem-set/log`} target="_blank" rel="noreferrer">
          show the log
        </a>
      </span>,
    );
  }
  if (a.hasProblemSetSource) {
    parts.push(
      <a key="tex" href={`/api/assignments/${a.id}/problem-set/source`} target="_blank" rel="noreferrer">
        .tex source
      </a>,
    );
  }
  return (
    <>
      {parts.map((p, i) => (
        <span key={i}>
          {' · '}
          {p}
        </span>
      ))}
    </>
  );
}

function BigStat({ n, of, unit, label, accent }: { n: number; of?: number; unit?: string; label: string; accent?: boolean }) {
  return (
    <div className="big-stat">
      <div className={`big-n${accent ? ' accent-text' : ''}`}>
        {n}
        {of !== undefined && <span className="big-of"> / {of}</span>}
        {unit && <span className="big-of"> {unit}</span>}
      </div>
      <div className="label">{label}</div>
    </div>
  );
}

/** Needs attention for a course, or across all courses for the superuser (PLAN.md). */
export function AttentionList({ path, showCourse }: { path: string; showCourse?: boolean }) {
  const q = useApi<AttentionItem[]>(path);
  if (!q.data) return null;
  return (
    <section>
      <div className="section-label">Needs attention</div>
      {q.data.length === 0 ? (
        <p className="muted small pad">Nothing waiting on anyone.</p>
      ) : (
        <ul className="rows attention-list">
          {q.data.map((x, i) => (
            <li key={i}>
              <Link to={x.submissionId ? `/grade/${x.submissionId}` : `/a/${x.assignmentId}`} className="strong">
                {x.studentName}
              </Link>{' '}
              <span className="muted small">
                · {showCourse && `${x.courseTitle} · `}
                <Link to={`/a/${x.assignmentId}`}>{x.assignmentTitle}</Link> · since {short(x.since)}
              </span>
              <br />
              <span className="muted">{x.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
