import type { FastifyRequest } from 'fastify';
import type { Auth, Person } from './auth.ts';
import { one, type Queryable } from './db.ts';
import { forbidden, isUuid, notFound, unauthorized } from './http.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set from the session cookie on every request; null when signed out. */
    auth: Auth | null;
    /** Set for routes whose params name a course, assignment or submission. */
    access: Access | null;
  }
}

export type Role = 'instructor' | 'grader' | 'student';

/** The requester's standing in the course a route's ids belong to (§3). */
export type Access = { courseId: string; role: Role | null; superuser: boolean };

type IdParams = { courseId?: string; assignmentId?: string; submissionId?: string };

/** Resolve the course named by a route's ids and the person's role in it; null if neither member nor superuser. */
export async function resolveAccess(db: Queryable, person: Person, params: IdParams): Promise<Access | null> {
  let courseId: string | undefined;
  if (params.courseId) {
    courseId = (await one<{ id: string }>(db, 'select id from course where id = $1', [params.courseId]))?.id;
  } else if (params.assignmentId) {
    courseId = (await one<{ course_id: string }>(db, 'select course_id from assignment where id = $1', [params.assignmentId]))
      ?.course_id;
  } else if (params.submissionId) {
    courseId = (
      await one<{ course_id: string }>(
        db,
        'select a.course_id from submission s join assignment a on a.id = s.assignment_id where s.id = $1',
        [params.submissionId],
      )
    )?.course_id;
  }
  if (!courseId) return null;
  // A membership counts until twelve months after the program ends (retention.ts).
  const m = await one<{ role: Role }>(db, 'select role from membership where course_id = $1 and person_id = $2 and course_open(course_id)', [
    courseId,
    person.id,
  ]);
  if (!m && !person.is_superuser) return null;
  return { courseId, role: m?.role ?? null, superuser: person.is_superuser };
}

export const isStaff = (a: Access) => a.superuser || a.role === 'instructor' || a.role === 'grader';
export const isInstructor = (a: Access) => a.superuser || a.role === 'instructor';

export function idParamsOf(params: unknown): IdParams | null {
  const p = (params ?? {}) as Record<string, unknown>;
  const out: IdParams = {};
  for (const k of ['courseId', 'assignmentId', 'submissionId'] as const) {
    if (p[k] === undefined) continue;
    if (!isUuid(p[k])) throw notFound();
    out[k] = p[k];
  }
  return Object.keys(out).length ? out : null;
}

export function authOf(req: FastifyRequest) {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

export function accessOf(req: FastifyRequest): Access {
  if (!req.access) throw notFound();
  return req.access;
}

export function requireStaff(req: FastifyRequest): Access {
  const a = accessOf(req);
  if (!isStaff(a)) throw forbidden();
  return a;
}

export function requireInstructor(req: FastifyRequest): Access {
  const a = accessOf(req);
  if (!isInstructor(a)) throw forbidden();
  return a;
}

export function requireStudent(req: FastifyRequest): Access {
  const a = accessOf(req);
  if (a.role !== 'student') throw forbidden('Only students submit');
  return a;
}
