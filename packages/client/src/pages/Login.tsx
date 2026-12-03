import { useTitle } from '../ui/title.ts';
import { useState, type SubmitEvent } from 'react';
import { useSearchParams } from 'react-router';
import { post } from '../api.ts';
import { ErrorText } from '../ui/Layout.tsx';
import { LegalFooter } from './Legal.tsx';
import { SiteName } from '../ui/SiteName.tsx';

export function Login() {
  const [params] = useSearchParams();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  useTitle(['Sign in']);

  const run = (fn: () => Promise<void>) => async (e: SubmitEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  };

  const requestCode = run(async () => {
    await post('/api/auth/request', { email });
    setStep('code');
  });

  const verify = run(async () => {
    await post('/api/auth/verify', { email, code: code.replace(/\s/g, '') });
    const next = params.get('next');
    location.assign(next?.startsWith('/') && !next.startsWith('//') ? next : '/');
  });

  return (
    <main className="login">
      <SiteName />
      <h1 className="display">Sign in</h1>
      {step === 'email' ? (
        <form onSubmit={requestCode} className="stack">
          <p className="muted">We’ll email you a six-digit code. Use the address your course has on its roster.</p>
          <label className="field">
            <span className="label">Email</span>
            <input
              type="email"
              autoComplete="email"
              required
              autoFocus
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <ErrorText error={error} />
          <button className="button" disabled={busy}>
            Email me a code
          </button>
        </form>
      ) : (
        <form onSubmit={verify} className="stack">
          <p className="muted">
            If <b>{email}</b> is on a course roster, a code is on its way. It works once, for ten minutes.
          </p>
          <label className="field">
            <span className="label">Code</span>
            <input
              className="code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\s*\d{3}\s*\d{3}\s*"
              maxLength={7}
              required
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </label>
          <ErrorText error={error} />
          <div className="row">
            <button className="button" disabled={busy}>
              Sign in
            </button>
            <button
              type="button"
              className="link"
              onClick={() => {
                setStep('email');
                setCode('');
                setError(null);
              }}
            >
              Use a different email
            </button>
          </div>
        </form>
      )}
      <p className="hint">
        By signing in you agree to the <a href="/terms">terms of use</a>; see how we handle your information in the{' '}
        <a href="/privacy">privacy policy</a>.
      </p>
      <LegalFooter />
    </main>
  );
}
