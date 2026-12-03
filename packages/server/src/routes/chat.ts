import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { accessOf, authOf, isStaff, requireStaff } from '../access.ts';
import type { Deps } from '../app.ts';
import { many, one } from '../db.ts';
import { badRequest, isUuid, notFound, parse } from '../http.ts';
import { queueMessageEmails } from '../notify.ts';

const MAX_MESSAGE = 5000;
const MessageBody = z.object({ body: z.string().trim().min(1).max(MAX_MESSAGE), student: z.string().optional() });
const BankQuery = z.object({ problem: z.string() });

/**
 * Chat (PLAN.md): one thread per student per assignment, visible to all
 * course staff; no private one-to-one channel. The timeline is a query:
 * messages, submissions and returns interleaved (§2).
 */
export function chatRoutes({ db, jobs }: Deps) {
  /** Which student's thread a request means: a student's own; staff name one in the course. */
  async function studentFor(req: Parameters<typeof accessOf>[0], given: unknown): Promise<string> {
    const a = accessOf(req);
    if (!isStaff(a)) return authOf(req).person.id;
    if (!isUuid(given)) throw badRequest('Name the student');
    const m = await one(db, `select 1 from membership where course_id = $1 and person_id = $2 and role = 'student'`, [a.courseId, given]);
    if (!m) throw notFound();
    return given;
  }

  return async (app: FastifyInstance) => {
    app.get('/api/assignments/:assignmentId/thread', async (req) => {
      const { assignmentId } = req.params as { assignmentId: string };
      const studentId = await studentFor(req, (req.query as { student?: string }).student);
      const me = authOf(req);
      const thread = await one<{ id: string }>(db, 'select id from thread where assignment_id = $1 and student_id = $2', [assignmentId, studentId]);
      const items = await many<{ kind: string; at: Date }>(
        db,
        `select 'message' as kind, m.id, m.created_at as at, m.body,
                coalesce(nullif(p.name, ''), p.email) as "authorName", m.author_id = $2 as "byStudent", m.author_id = $3 as mine,
                null::int as version, null::int as "pageCount"
           from message m join thread t on t.id = m.thread_id left join person p on p.id = m.author_id
          where t.assignment_id = $1 and t.student_id = $2
         union all
         select 'submitted', s.id, s.submitted_at, s.original_name, null, true, false, s.version, s.page_count
           from submission s where s.assignment_id = $1 and s.student_id = $2
         union all
         select 'returned', l.id, l.returned_at, null, null, false, false, s.version, null
           from submission s join feedback_layer l on l.submission_id = s.id
          where s.assignment_id = $1 and s.student_id = $2 and l.returned_at is not null
         order by at`,
        [assignmentId, studentId, me.person.id],
      );
      // Reading marks the thread read for this person (not while viewing as someone).
      if (thread && !me.readOnly) {
        await db.query(
          `insert into thread_read (thread_id, person_id, read_through) values ($1, $2, now())
           on conflict (thread_id, person_id) do update set read_through = excluded.read_through`,
          [thread.id, me.person.id],
        );
      }
      const student = await one(db, `select id, coalesce(nullif(name, ''), email) as name from person where id = $1`, [studentId]);
      return { student, items };
    });

    app.post('/api/assignments/:assignmentId/thread/messages', async (req) => {
      const { assignmentId } = req.params as { assignmentId: string };
      const body = parse(MessageBody, req.body);
      const studentId = await studentFor(req, body.student);
      const thread = await one<{ id: string }>(
        db,
        `insert into thread (assignment_id, student_id) values ($1, $2)
         on conflict (assignment_id, student_id) do update set assignment_id = excluded.assignment_id returning id`,
        [assignmentId, studentId],
      );
      const msg = await one(
        db,
        'insert into message (thread_id, author_id, body) values ($1, $2, $3) returning id, created_at as at',
        [thread!.id, authOf(req).person.id, body.body],
      );
      await db.query(
        `insert into thread_read (thread_id, person_id, read_through) values ($1, $2, now())
         on conflict (thread_id, person_id) do update set read_through = excluded.read_through`,
        [thread!.id, authOf(req).person.id],
      );
      await queueMessageEmails(db, jobs, thread!.id, authOf(req).person.id);
      return msg;
    });

    /**
     * Comment bank (PLAN.md): every note written on problem k in this
     * assignment, offered for reuse on problem k. The browser fuzzy-matches.
     */
    app.get('/api/assignments/:assignmentId/bank', async (req) => {
      requireStaff(req);
      const { assignmentId } = req.params as { assignmentId: string };
      const { problem } = parse(BankQuery, req.query);
      if (!isUuid(problem)) throw notFound();
      return many(
        db,
        `select btrim(n.body) as body, count(*)::int as uses, max(n.created_at) as "lastUsed"
           from note n join feedback_layer l on l.id = n.layer_id join submission s on s.id = l.submission_id
          where s.assignment_id = $1 and n.problem_id = $2 and btrim(n.body) <> ''
          group by btrim(n.body)
          order by uses desc, "lastUsed" desc
          limit 200`,
        [assignmentId, problem],
      );
    });
  };
}
