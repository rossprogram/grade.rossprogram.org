import { Link } from 'react-router';
import type { Feedback, FeedbackNote, Problem, Submission } from '../api.ts';
import { TeX } from '../ui/TeX.tsx';
import type { Macros } from '../tex.ts';

export type SquareState = 'feedback' | 'reviewed' | 'none';

/** One square per problem (mock: student assignment page). */
export function ProblemSquares({ problems, squares }: { problems: Problem[]; squares: Record<string, SquareState> | null }) {
  const LABEL: Record<SquareState, string> = {
    feedback: 'has feedback',
    reviewed: 'read, no comments',
    none: squares ? 'not reviewed' : 'no feedback yet',
  };
  return (
    <div className="stack tight">
      <nav aria-label="Problems" className="squares big">
        {problems.map((p) => {
          const state = squares?.[p.id] ?? 'none';
          const cls = state === 'feedback' ? ' feedback' : state === 'reviewed' ? ' reviewed' : '';
          return state === 'feedback' ? (
            <a key={p.id} href={`#problem-${p.label}`} className={`square${cls}`} aria-label={`Problem ${p.label}, ${LABEL[state]}`}>
              {p.label}
            </a>
          ) : (
            <span key={p.id} className={`square${cls}`} aria-label={`Problem ${p.label}, ${LABEL[state]}`}>
              {p.label}
            </span>
          );
        })}
      </nav>
      {squares ? (
        <div className="legend">
          <span>
            <span className="key feedback" /> Feedback for you
          </span>
          <span>
            <span className="key reviewed" /> Read, no comments
          </span>
          <span>
            <span className="key" /> Not reviewed
          </span>
        </div>
      ) : (
        <p className="hint">Squares fill in when course staff return feedback.</p>
      )}
    </div>
  );
}

/**
 * Returned feedback, general comments first, then problems in order (PLAN.md,
 * Student view). Pinned notes say where they are and link to the pages.
 */
export function FeedbackList(props: {
  version: Submission;
  feedback: Feedback;
  problems: Problem[];
  macros: Macros;
  pagesHref: string;
}) {
  const { feedback, problems, macros } = props;
  const general = feedback.notes.filter((n) => !n.problemId);
  const inkPage = new Map((feedback.inked ?? []).map((k) => [k.problemId, k.page]));
  const byProblem = problems
    .map((p) => ({ p, notes: feedback.notes.filter((n) => n.problemId === p.id), inkPage: inkPage.get(p.id) }))
    .filter((x) => x.notes.length > 0 || x.inkPage !== undefined);
  const reviewed = new Set(feedback.reviewed);
  const quiet = problems.filter((p) => reviewed.has(p.id) && !byProblem.some((x) => x.p.id === p.id));

  return (
    <section className="feedback-list">
      <div className="section-label">Feedback on version {props.version.version}</div>
      {general.length > 0 && (
        <article className="feedback-item">
          <div className="feedback-key label">All</div>
          <div className="stack tight">
            {general.map((n) => (
              <FeedbackNoteView key={n.id} note={n} macros={macros} pagesHref={props.pagesHref} />
            ))}
          </div>
        </article>
      )}
      {byProblem.map(({ p, notes, inkPage }) => (
        <article key={p.id} id={`problem-${p.label}`} className="feedback-item">
          <div className="feedback-key numeral-sm">{p.label}</div>
          <div className="stack tight">
            {notes.map((n) => (
              <FeedbackNoteView key={n.id} note={n} macros={macros} pagesHref={props.pagesHref} />
            ))}
            {inkPage !== undefined && (
              <p className="small">
                <Link to={`${props.pagesHref}#page-${inkPage + 1}`}>Marked in ink, from page {inkPage + 1} →</Link>
              </p>
            )}
          </div>
        </article>
      ))}
      {general.length === 0 && byProblem.every((x) => x.notes.length === 0) && <p className="muted pad">No written comments.</p>}
      <div className="feedback-foot">
        <span className="muted small">{quietLine(quiet)}</span>
        <Link to={props.pagesHref} className="strong">
          Open your pages with ink →
        </Link>
      </div>
    </section>
  );
}

function FeedbackNoteView({ note, macros, pagesHref }: { note: FeedbackNote; macros: Macros; pagesHref: string }) {
  return (
    <div>
      <TeX src={note.body} macros={macros} className="feedback-text" />
      <p className="small muted note-by">
        {note.authorName ?? 'Course staff'}
        {note.anchorKind === 'point' && note.page !== null && (
          <>
            {' · '}
            <Link to={`${pagesHref}#note-${note.id}`}>pinned on page {note.page + 1}</Link>
          </>
        )}
      </p>
    </div>
  );
}

function quietLine(ps: Problem[]): string {
  if (ps.length === 0) return '';
  const labels = ps.map((p) => p.label);
  const list = labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}`;
  return `${labels.length === 1 ? 'Problem' : 'Problems'} ${list} ${labels.length === 1 ? 'was' : 'were'} read and had no comments.`;
}
