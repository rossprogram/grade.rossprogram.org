import { useEffect, useState, type KeyboardEvent, type SubmitEvent } from 'react';
import { post, useApi } from '../api.ts';
import { short } from '../format.ts';
import type { Macros } from '../tex.ts';
import { ErrorText } from './Layout.tsx';
import { useReadOnly } from './session.tsx';
import { TeX } from './TeX.tsx';

type Item = {
  kind: 'message' | 'submitted' | 'returned';
  id: string;
  at: string;
  body: string | null;
  authorName: string | null;
  byStudent: boolean;
  mine: boolean;
  version: number | null;
  pageCount: number | null;
};

const POLL_MS = 20_000;

/**
 * One thread per student per assignment, as a timeline of messages,
 * submissions and returns (PLAN.md, Chat). Staff pass the student; a student
 * sees their own. Messages use the same TeX as notes.
 */
export function Thread(props: { assignmentId: string; student?: string; studentName?: string; macros: Macros; compact?: boolean }) {
  const path = `/api/assignments/${props.assignmentId}/thread${props.student ? `?student=${props.student}` : ''}`;
  const q = useApi<{ student: { id: string; name: string }; items: Item[] }>(path);
  const readOnly = useReadOnly();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const staff = props.student !== undefined;

  useEffect(() => {
    const t = setInterval(q.reload, POLL_MS);
    return () => clearInterval(t);
  }, [q.reload]);

  const send = async (e?: SubmitEvent) => {
    e?.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await post(`/api/assignments/${props.assignmentId}/thread/messages`, { body: text, student: props.student });
      setText('');
      q.reload();
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send();
  };

  const who = (i: Item) => (i.mine ? 'You' : (i.authorName ?? 'Course staff'));
  const studentWord = staff ? (props.studentName ?? q.data?.student.name ?? 'Student') : 'You';

  return (
    <section className="thread">
      <div className="section-label">Thread</div>
      {q.data && q.data.items.length === 0 && <p className="muted small pad">No messages yet.</p>}
      <ol className="timeline">
        {q.data?.items.map((i) => (
          <li key={`${i.kind}-${i.id}`}>
            <span className="when">{short(i.at)}</span>
            <span className="what">
              {i.kind === 'submitted' && (
                <>
                  <b>{studentWord} submitted</b> {i.body}
                  {i.pageCount ? ` · ${i.pageCount} pages` : ''}
                  {i.version && i.version > 1 ? ` (version ${i.version})` : ''}
                </>
              )}
              {i.kind === 'returned' && <b className="accent-text">Feedback returned{i.version && i.version > 1 ? ` on version ${i.version}` : ''}</b>}
              {i.kind === 'message' && (
                <>
                  <b>{who(i)}</b>
                  <TeX src={i.body ?? ''} macros={props.macros} className="message-text" />
                </>
              )}
            </span>
          </li>
        ))}
      </ol>
      {!readOnly && (
        <form onSubmit={send} className="stack tight composer">
          <label htmlFor={`msg-${props.assignmentId}`} className="label">
            {staff ? `Message ${props.studentName ?? 'the student'} (all course staff see this)` : 'Message course staff'}
          </label>
          <textarea
            id={`msg-${props.assignmentId}`}
            rows={props.compact ? 2 : 3}
            placeholder="Write with $…$ for math"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKey}
          />
          <div className="row compact">
            <button className="button small-button" disabled={busy || !text.trim()}>
              Send
            </button>
            <span className="hint">⌘↵ to send</span>
          </div>
          <ErrorText error={error} />
        </form>
      )}
    </section>
  );
}
