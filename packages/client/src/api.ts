import { useCallback, useEffect, useState } from 'react';

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/') && location.pathname !== '/login') {
      location.assign(`/login?next=${encodeURIComponent(location.pathname)}`);
    }
    throw new ApiError(res.status, (data as { error?: string } | null)?.error ?? res.statusText);
  }
  return data as T;
}

export const get = <T>(path: string) => api<T>('GET', path);
export const post = <T>(path: string, body: unknown = {}) => api<T>('POST', path, body);
export const patch = <T>(path: string, body: unknown) => api<T>('PATCH', path, body);
export const put = <T>(path: string, body: unknown) => api<T>('PUT', path, body);
export const del = <T>(path: string) => api<T>('DELETE', path);

/** Load a GET endpoint; `reload` refetches. `data` stays while reloading. */
export function useApi<T>(path: string | null) {
  const [state, setState] = useState<{ data: T | null; error: ApiError | null; loading: boolean }>({
    data: null,
    error: null,
    loading: true,
  });
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!path) return;
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    get<T>(path).then(
      (data) => live && setState({ data, error: null, loading: false }),
      (error: ApiError) => live && setState((s) => ({ data: s.data, error, loading: false })),
    );
    return () => {
      live = false;
    };
  }, [path, n]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  return { ...state, reload };
}

// Shapes the server returns.

export type Role = 'instructor' | 'grader' | 'student';

export type Me = {
  person: { id: string; email: string; name: string; isSuperuser: boolean };
  viewingAs: { actorName: string } | null;
  preferences: { notifyMessages: boolean };
  canViewAs: boolean;
  courses: { id: string; title: string; role: Role | null }[];
};

export type Submission = {
  id: string;
  version: number;
  sourceKind: 'pdf' | 'tex';
  originalName: string;
  byteSize: number;
  pageCount: number | null;
  processingState: 'pending' | 'ready' | 'failed';
  processingError: string | null;
  submittedAt: string;
  late: boolean;
  /** Students: set once feedback is returned. */
  returnedAt?: string | null;
  /** Students, once returned: problem id → square state. */
  squares?: Record<string, 'feedback' | 'reviewed' | 'none'> | null;
  /** Staff only. */
  layer?: { state: 'submitted' | 'drafted' | 'returned'; returnedAt: string | null; claimedBy: string | null; stuck: string | null } | null;
};

export type Problem = { id: string; position: number; label: string };

export type AssignmentDetail = {
  assignment: {
    id: string;
    title: string;
    dueAt: string;
    courseId: string;
    courseTitle: string;
    macroPreamble: string;
    hasProblemSet: boolean;
    problemSetState: 'ready' | 'compiling' | 'failed' | null;
    hasProblemSetSource: boolean;
  };
  problems: Problem[];
  role: Role | null;
  superuser: boolean;
  maxUploadBytes: number;
  versions?: Submission[];
  students?: { personId: string; name: string; email: string; versionCount: number; latest: Submission | null }[];
  /** Staff: a problem list proposed from the problem-set PDF, waiting to be confirmed. */
  proposedProblems?: string[] | null;
};

export type AssignmentRow = {
  id: string;
  title: string;
  dueAt: string;
  problemCount: number;
  submittedCount?: number;
  studentCount?: number;
  mine?: { version: number; submittedAt: string; late: boolean } | null;
};

export type RosterEntry = { personId: string; email: string; name: string; role: Role };

export const isStaffRole = (role: Role | null, superuser: boolean) => superuser || role === 'instructor' || role === 'grader';

export type FeedbackNote = {
  id: string;
  anchorKind: 'submission' | 'problem' | 'point';
  problemId: string | null;
  page: number | null;
  x: number | null;
  y: number | null;
  body: string;
  createdAt: string;
  authorName: string | null;
};

/** `inked`: problems with ink in their regions, and the first page it's on. */
export type Feedback = { returnedAt: string | null; notes: FeedbackNote[]; reviewed: string[]; inked?: { problemId: string; page: number }[] };
