import { useState, type SubmitEvent } from 'react';
import { useParams } from 'react-router';
import { del, post, useApi, type Role, type RosterEntry } from '../api.ts';
import { ErrorText, Page } from '../ui/Layout.tsx';
import { useReadOnly, useSession } from '../ui/session.tsx';
import type { CourseInfo } from './Course.tsx';

const ROLES: Role[] = ['student', 'grader', 'instructor'];

/** Parse pasted lines: "email", "email, Name", "Name, email", or "Name <email>". */
export function parseRosterText(text: string): { email: string; name?: string }[] {
  const out: { email: string; name?: string }[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/[^\s<>,;]+@[^\s<>,;]+/);
    if (!m) continue;
    const email = m[0];
    const name = line
      .replace(m[0], '')
      .replace(/[<>,;\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    out.push(name ? { email, name } : { email });
  }
  return out;
}

export function Roster() {
  const { courseId } = useParams();
  const { me } = useSession();
  const readOnly = useReadOnly();
  const course = useApi<CourseInfo>(`/api/courses/${courseId}`);
  const roster = useApi<RosterEntry[]>(`/api/courses/${courseId}/roster`);
  const [text, setText] = useState('');
  const [role, setRole] = useState<Role>('student');
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);

  if (course.error || roster.error) return <Page><ErrorText error={course.error ?? roster.error} /></Page>;
  if (!course.data || !roster.data) return null;
  const instructor = (course.data.superuser || course.data.role === 'instructor') && !readOnly;
  const parsed = parseRosterText(text);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      roster.reload();
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  };

  const add = (e: SubmitEvent) => {
    e.preventDefault();
    void act(async () => {
      await post(`/api/courses/${courseId}/roster`, { entries: parsed.map((p) => ({ ...p, role })) });
      setText('');
    });
  };

  const setPersonRole = (p: RosterEntry, r: Role) =>
    act(() => post(`/api/courses/${courseId}/roster`, { entries: [{ email: p.email, role: r }] }));

  const counts = ROLES.map((r) => [r, roster.data!.filter((p) => p.role === r).length] as const);

  return (
    <Page crumbs={[{ label: course.data.course.title, to: `/c/${courseId}` }, { label: 'Roster' }]}>
      <div className="title-row">
        <h1 className="display">Roster</h1>
        <p className="muted tabular">{counts.map(([r, n]) => `${n} ${r}${n === 1 ? '' : 's'}`).join(' · ')}</p>
      </div>

      {instructor && (
        <form className="stack narrow edit-box" onSubmit={add}>
          <label className="field">
            <span className="label">Add people</span>
            <textarea
              rows={4}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={'One per line, such as\nAda Okafor <ada@example.org>\nben@example.org, Ben Hart'}
            />
          </label>
          <div className="row">
            <label className="row compact">
              <span className="label">as</span>
              <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
                {ROLES.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            <button className="button" disabled={busy || parsed.length === 0}>
              Add {parsed.length > 0 ? parsed.length : ''}
            </button>
          </div>
          <p className="hint">People on the roster can sign in with their email. Adding someone already here changes their role.</p>
        </form>
      )}
      <ErrorText error={error} />

      <table className="table">
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Email</th>
            <th scope="col">Role</th>
            {instructor && <th scope="col"><span className="visually-hidden">Remove</span></th>}
          </tr>
        </thead>
        <tbody>
          {roster.data.map((p) => (
            <tr key={p.personId}>
              <th scope="row">{p.name || <span className="muted">—</span>}</th>
              <td>{p.email}</td>
              <td>
                {instructor && p.personId !== me.person.id ? (
                  <select
                    aria-label={`Role for ${p.name || p.email}`}
                    value={p.role}
                    disabled={busy}
                    onChange={(e) => void setPersonRole(p, e.target.value as Role)}
                  >
                    {ROLES.map((r) => (
                      <option key={r}>{r}</option>
                    ))}
                  </select>
                ) : (
                  p.role
                )}
              </td>
              {instructor && (
                <td>
                  {p.personId !== me.person.id && (
                    <button
                      className="link"
                      disabled={busy}
                      onClick={() => void act(() => del(`/api/courses/${courseId}/roster/${p.personId}`))}
                    >
                      Remove
                    </button>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </Page>
  );
}
