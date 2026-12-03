import { useState, type SubmitEvent } from 'react';
import { del, patch, post, useApi } from '../api.ts';
import { day } from '../format.ts';
import { ErrorText, Page } from '../ui/Layout.tsx';
import { useReadOnly, useSession } from '../ui/session.tsx';

type Token = { id: string; label: string; createdAt: string; lastUsedAt: string | null };

/** Personal API tokens for editing feedback.tex in an external editor (ARCHITECTURE.md §6). */
export function Account() {
  const { me, reload } = useSession();
  const readOnly = useReadOnly();
  const tokens = useApi<Token[]>('/api/tokens');
  const [label, setLabel] = useState('');
  const [fresh, setFresh] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);

  const create = async (e: SubmitEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const t = await post<{ token: string }>('/api/tokens', { label });
      setFresh(t.token);
      setLabel('');
      tokens.reload();
    } catch (err) {
      setError(err as Error);
    }
  };

  const origin = location.origin;
  return (
    <Page crumbs={[{ label: 'Account' }]}>
      <h1 className="display">Account</h1>
      <p className="muted">
        {me.person.name} · {me.person.email}
      </p>

      <section className="stack narrow-wide">
        <div className="section-label">Email</div>
        <label className="row compact">
          <input
            type="checkbox"
            checked={me.preferences.notifyMessages}
            disabled={readOnly}
            onChange={(e) => void patch('/api/me/preferences', { notifyMessages: e.target.checked }).then(reload)}
          />
          Email me about new messages (at most one email a day)
        </label>
        <p className="hint">
          Sign-in codes{me.courses.some((c) => c.role === 'student') ? ' and notices that feedback has been returned' : ''} are always
          sent. Emails come from no-reply@rossprogram.org.
        </p>
      </section>

      <section className="stack narrow-wide">
        <div className="section-label">Editing feedback in your own editor</div>
        <p>
          Every submission’s written notes (not ink or pinned notes) can be read and written as a <code>feedback.tex</code> file. “Download
          all” on a problem set includes each student’s file and a <code>push-feedback.mjs</code> script that sends your edits back; a
          file stays a draft unless you push with <code>--return</code>.
        </p>
        <pre className="code-block">{`GRADE_TOKEN=<token> node push-feedback.mjs            # save edited files as drafts
GRADE_TOKEN=<token> node push-feedback.mjs --return   # and return them

# One submission by hand:
curl -H "Authorization: Bearer <token>" -D - \\
  ${origin}/api/submissions/<id>/feedback.tex > feedback.tex
curl -X PUT -H "Authorization: Bearer <token>" -H 'If-Match: <ETag from above>' \\
  -H 'Content-Type: text/x-tex' --data-binary @feedback.tex \\
  ${origin}/api/submissions/<id>/feedback.tex`}</pre>
        <p className="hint">
          Text before any marker is a note on the whole submission; <code>%% problem 3</code> starts a note on problem 3, and{' '}
          <code>%% general</code> a further general note. A push is refused if someone changed that student’s notes since you downloaded
          them, so nothing is overwritten.
        </p>
      </section>

      <section className="stack narrow-wide">
        <div className="section-label">Personal tokens</div>
        {fresh && (
          <div className="token-fresh" role="status">
            <p className="strong">Copy this token now; it won’t be shown again.</p>
            <code className="token">{fresh}</code>
          </div>
        )}
        {!readOnly && (
          <form className="row" onSubmit={create}>
            <label className="visually-hidden" htmlFor="token-label">
              Token name
            </label>
            <input id="token-label" placeholder="Name, such as “laptop emacs”" value={label} onChange={(e) => setLabel(e.target.value)} />
            <button className="button">Create token</button>
          </form>
        )}
        <ErrorText error={error} />
        {tokens.data && tokens.data.length > 0 && (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Created</th>
                <th scope="col">Last used</th>
                <th scope="col">
                  <span className="visually-hidden">Delete</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {tokens.data.map((t) => (
                <tr key={t.id}>
                  <th scope="row">{t.label || <span className="muted">Unnamed</span>}</th>
                  <td>{day(t.createdAt)}</td>
                  <td>{t.lastUsedAt ? day(t.lastUsedAt) : <span className="muted">Never</span>}</td>
                  <td>
                    {!readOnly && (
                      <button className="link" onClick={() => void del(`/api/tokens/${t.id}`).then(tokens.reload)}>
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </Page>
  );
}
