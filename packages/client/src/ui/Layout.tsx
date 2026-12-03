import { Fragment, type ReactNode } from 'react';
import { Link, Outlet } from 'react-router';
import { post } from '../api.ts';
import { useSession } from './session.tsx';

export type Crumb = { label: string; to?: string };

/** Header with breadcrumbs (as in the student mock), plus the view-as banner. */
export function Layout() {
  const { me } = useSession();
  const stopViewing = async () => {
    await post('/api/auth/view-as', { personId: null });
    location.assign('/admin');
  };
  return (
    <div className="site">
      {me.viewingAs && (
        <div className="viewing-as" role="status">
          Viewing as <b>{me.person.name || me.person.email}</b>, read-only.{' '}
          <button className="link" onClick={stopViewing}>
            Stop
          </button>
        </div>
      )}
      <Outlet />
    </div>
  );
}

export function Header({ crumbs = [] }: { crumbs?: Crumb[] }) {
  const { me } = useSession();
  const signOut = async () => {
    await post('/api/auth/logout');
    location.assign('/login');
  };
  return (
    <header className="site-header">
      <nav className="crumbs" aria-label="Breadcrumbs">
        <Link to="/" className="crumb-home">
          Ross grading
        </Link>
        {crumbs.map((c, i) => (
          <Fragment key={i}>
            <span className="sep" aria-hidden="true">
              /
            </span>
            {c.to ? <Link to={c.to}>{c.label}</Link> : <span aria-current="page">{c.label}</span>}
          </Fragment>
        ))}
      </nav>
      <div className="who">
        {me.canViewAs && !me.viewingAs && <Link to="/admin">Admin</Link>}
        <Link to="/account" className="muted">
          {me.person.name || me.person.email}
        </Link>
        {!me.viewingAs && (
          <button className="link" onClick={signOut}>
            Sign out
          </button>
        )}
      </div>
    </header>
  );
}

export function Page({ crumbs, children }: { crumbs?: Crumb[]; children: ReactNode }) {
  return (
    <>
      <Header crumbs={crumbs} />
      <main className="page">{children}</main>
      <footer className="site-footer">
        <Link to="/privacy">Privacy</Link>
        <Link to="/terms">Terms</Link>
      </footer>
    </>
  );
}

export function ErrorText({ error }: { error: Error | null | undefined }) {
  if (!error) return null;
  return (
    <p className="form-error" role="alert">
      {error.message}
    </p>
  );
}
