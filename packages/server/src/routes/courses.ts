import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { accessOf, authOf, requireInstructor, requireStaff } from '../access.ts';
import type { Deps } from '../app.ts';
import { normalizeEmail } from '../auth.ts';
import { many, one, tx } from '../db.ts';
import { badRequest, forbidden, isUuid, notFound, parse } from '../http.ts';

const RoleEnum = z.enum(['instructor', 'grader', 'student']);
const RosterBody = z.object({
  entries: z
    .array(z.object({ email: z.string().trim().pipe(z.email().max(320)), name: z.string().max(200).optional(), role: RoleEnum }))
    .min(1)
    .max(1000),
});
const CourseBody = z.object({ title: z.string().trim().min(1).max(200) });
const CoursePatch = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  macroPreamble: z.string().max(20_000).optional(),
});

export type RosterEntry = { personId: string; email: string; name: string; role: string };

export function courseRoutes({ db, layers }: Deps) {
  const roster = (courseId: string) =>
    many<RosterEntry>(
      db,
      `select p.id as "personId", p.email, p.name, m.role
         from membership m join person p on p.id = m.person_id
        where m.course_id = $1
        order by array_position(array['instructor','grader','student']::course_role[], m.role), p.name, p.email`,
      [courseId],
    );

  return async (app: FastifyInstance) => {
    app.post('/api/courses', async (req) => {
      if (!authOf(req).person.is_superuser) throw forbidden();
      const { title } = parse(CourseBody, req.body);
      return one(db, 'insert into course (title) values ($1) returning id, title', [title]);
    });

    app.get('/api/courses/:courseId', async (req) => {
      const a = accessOf(req);
      const course = await one<{ id: string; title: string; macroPreamble: string }>(
        db,
        'select id, title, macro_preamble as "macroPreamble" from course where id = $1',
        [a.courseId],
      );
      return { course, role: a.role, superuser: a.superuser };
    });

    app.patch('/api/courses/:courseId', async (req) => {
      const a = requireInstructor(req);
      const body = parse(CoursePatch, req.body);
      return one(
        db,
        `update course set title = coalesce($2, title), macro_preamble = coalesce($3, macro_preamble)
          where id = $1 returning id, title, macro_preamble as "macroPreamble"`,
        [a.courseId, body.title ?? null, body.macroPreamble ?? null],
      );
    });

    app.get('/api/courses/:courseId/roster', async (req) => roster(requireStaff(req).courseId));

    /**
     * Add or update people. Creates the person on first sight (rostering is the
     * only way in), sets a name only when one is given, and sets the role.
     */
    app.post('/api/courses/:courseId/roster', async (req) => {
      const a = requireInstructor(req);
      const { entries } = parse(RosterBody, req.body);
      const changed: string[] = [];
      await tx(db, async (c) => {
        for (const e of entries) {
          const email = normalizeEmail(e.email);
          const name = e.name?.trim() || null;
          const p = await one<{ id: string }>(
            c,
            `insert into person (email, name) values ($1, coalesce($2, ''))
             on conflict (email) do update set name = coalesce($2, person.name)
             returning id`,
            [email, name],
          );
          const before = await one<{ role: string }>(
            c,
            'select role from membership where course_id = $1 and person_id = $2',
            [a.courseId, p!.id],
          );
          await c.query(
            `insert into membership (course_id, person_id, role) values ($1, $2, $3)
             on conflict (course_id, person_id) do update set role = excluded.role`,
            [a.courseId, p!.id, e.role],
          );
          if (before && before.role !== e.role) changed.push(p!.id);
        }
      });
      // A role change alters what open sockets may do: make them reconnect.
      for (const id of changed) layers.disconnectMember(id, a.courseId);
      return roster(a.courseId);
    });

    app.delete('/api/courses/:courseId/roster/:personId', async (req) => {
      const a = requireInstructor(req);
      const { personId } = req.params as { personId: string };
      if (!isUuid(personId)) throw notFound();
      if (personId === authOf(req).person.id) throw badRequest('You can’t remove yourself from the course');
      await db.query('delete from membership where course_id = $1 and person_id = $2', [a.courseId, personId]);
      layers.disconnectMember(personId, a.courseId);
      return roster(a.courseId);
    });
  };
}
