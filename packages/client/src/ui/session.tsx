import { createContext, useContext, type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router';
import { useApi, type Me } from '../api.ts';

const SessionContext = createContext<{ me: Me; reload: () => void } | null>(null);

export function useSession() {
  const s = useContext(SessionContext);
  if (!s) throw new Error('useSession outside RequireSession');
  return s;
}

/** True while a superuser is viewing as someone else: every write is refused, so hide write controls. */
export function useReadOnly(): boolean {
  return useSession().me.viewingAs !== null;
}

/** Loads /api/me; sends signed-out visitors to the login page. */
export function RequireSession({ children }: { children: ReactNode }) {
  const { data, error, reload } = useApi<Me>('/api/me');
  const loc = useLocation();
  if (error?.status === 401) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname)}`} replace />;
  if (error) return <p className="page-error">{error.message}</p>;
  if (!data) return null;
  return <SessionContext.Provider value={{ me: data, reload }}>{children}</SessionContext.Provider>;
}
