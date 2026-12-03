import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { accessOf, authOf, isStaff, requireInstructor, requireStaff } from '../access.ts';
import type { Deps } from '../app.ts';
import { many, one, tx, type Client } from '../db.ts';
import { badRequest, notFound, parse } from '../http.ts';
import { looksLikePdf, looksLikeText } from '../files.ts';

const Labels = z.array(z.string().trim().min(1).max(20)).max(100);
const CreateBody = z.object({
  title: z.string().trim().min(1).max(200),
  dueAt: z.iso.datetime({ offset: true }),
  problems: Labels,
});
const PatchBody = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  dueAt: z.iso.datetime({ offset: true }).optional(),
  problems: Labels.optional(),
  /** Drop a proposed problem list without using it. */
  dismissProposal: z.literal(true).optional(),
});
const PsKind = z.enum(['pdf', 'tex']).default('pdf');
const SlotBody = z.object({ size: z.number().int().positive(), kind: PsKind });
const KeyBody = z.object({ key: z.string().max(500), kind: PsKind });

/** Fields of a submission row as the client sees them. */
export const SUBMISSION_COLUMNS = `s.id, s.version, s.source_kind as "sourceKind", s.original_name as "originalName",
  s.byte_size as "byteSize", s.page_count as "pageCount", s.processing_state as "processingState",
  s.processing_error as "processingError", s.submitted_at as "submittedAt", s.submitted_at > a.due_at as late`;

/**
 * A student's own version, with its feedback state once returned: one square
 * per problem, 'feedback' (a note on it, or ink in its region), 'reviewed'
 * (read, no comments) or 'none'. Which problem ink belongs to: the ink_problem view.
 */
const STUDENT_VERSION_COLUMNS = `${SUBMISSION_COLUMNS},
  l.returned_at as "returnedAt",
  case when l.returned_at is null then null else (
    select json_object_agg(p.id,
      case when exists (select 1 from note n where n.layer_id = l.id and n.problem_id = p.id and btrim(n.body) <> '') then 'feedback'
           when exists (select 1 from ink_problem k where k.layer_id = l.id and k.problem_id = p.id) then 'feedback'
           when exists (select 1 from problem_review r where r.layer_id = l.id and r.problem_id = p.id) then 'reviewed'
           else 'none' end)
      from problem p where p.assignment_id = s.assignment_id) end as squares`;

/** Staff only: grading state of a submission's layer, including the stuck reason. */
const STAFF_LAYER_COLUMN = `(select json_build_object(
    'state', case when l.returned_at is not null then 'returned' when l.last_edit_at is not null then 'drafted' else 'submitted' end,
    'returnedAt', l.returned_at,
    'claimedBy', coalesce(nullif(cb.name, ''), cb.email),
    'stuck', l.stuck_reason)
  from feedback_layer l left join person cb on cb.id = l.claimed_by where l.submission_id = s.id) as layer`;

async function setProblems(c: Client, assignmentId: string, labels: string[]) {
  if (new Set(labels).size !== labels.length) throw badRequest('Problem labels must be different');
  // Keep problem ids stable by position: later notes and regions refer to them.
  await c.query('delete from problem where assignment_id = $1 and position > $2', [assignmentId, labels.length]);
  for (const [i, label] of labels.entries()) {
    await c.query(
      `insert into problem (assignment_id, position, label) values ($1, $2, $3)
       on conflict (assignment_id, position) do update set label = excluded.label`,
      [assignmentId, i + 1, label],
    );
  }
}

export function assignmentRoutes({ db, storage, config, jobs }: Deps) {
  return async (app: FastifyInstance) => {
    app.get('/api/courses/:courseId/assignments', async (req) => {
      const a = accessOf(req);
      if (isStaff(a)) {
        return many(
          db,
          `select a.id, a.title, a.due_at as "dueAt",
                  (select count(*) from problem p where p.assignment_id = a.id)::int as "problemCount",
                  (select count(distinct s.student_id) from submission s
                     join membership m on m.person_id = s.student_id and m.course_id = a.course_id and m.role = 'student'
                    where s.assignment_id = a.id)::int as "submittedCount",
                  (select count(*) from membership m where m.course_id = a.course_id and m.role = 'student')::int as "studentCount"
             from assignment a where a.course_id = $1 order by a.due_at, a.created_at`,
          [a.courseId],
        );
      }
      return many(
        db,
        `select a.id, a.title, a.due_at as "dueAt",
                (select count(*) from problem p where p.assignment_id = a.id)::int as "problemCount",
                (select json_build_object('version', s.version, 'submittedAt', s.submitted_at, 'late', s.submitted_at > a.due_at)
                   from submission s where s.assignment_id = a.id and s.student_id = $2
                  order by s.version desc limit 1) as mine
           from assignment a where a.course_id = $1 order by a.due_at, a.created_at`,
        [a.courseId, authOf(req).person.id],
      );
    });

    app.post('/api/courses/:courseId/assignments', async (req) => {
      const a = requireInstructor(req);
      const body = parse(CreateBody, req.body);
      return tx(db, async (c) => {
        const row = await one<{ id: string }>(
          c,
          `insert into assignment (course_id, title, due_at, problems_confirmed_at)
           values ($1, $2, $3, case when $4 then now() end) returning id`,
          [a.courseId, body.title, body.dueAt, body.problems.length > 0],
        );
        await setProblems(c, row!.id, body.problems);
        return row;
      });
    });

    app.get('/api/assignments/:assignmentId', async (req) => {
      const a = accessOf(req);
      const { assignmentId } = req.params as { assignmentId: string };
      const assignment = await one(
        db,
        `select a.id, a.title, a.due_at as "dueAt", a.course_id as "courseId", c.title as "courseTitle",
                c.macro_preamble as "macroPreamble", a.problem_set_key is not null as "hasProblemSet",
                a.problem_set_state as "problemSetState", a.problem_set_source_key is not null as "hasProblemSetSource"
           from assignment a join course c on c.id = a.course_id where a.id = $1`,
        [assignmentId],
      );
      const problems = await many(
        db,
        'select id, position, label from problem where assignment_id = $1 order by position',
        [assignmentId],
      );
      const base = { assignment, problems, role: a.role, superuser: a.superuser, maxUploadBytes: config.maxUploadBytes };
      if (!isStaff(a)) {
        const versions = await many(
          db,
          `select ${STUDENT_VERSION_COLUMNS} from submission s join assignment a on a.id = s.assignment_id
             left join feedback_layer l on l.submission_id = s.id
            where s.assignment_id = $1 and s.student_id = $2 order by s.version desc`,
          [assignmentId, authOf(req).person.id],
        );
        return { ...base, versions };
      }
      // Staff: every rostered student with their latest submission, if any.
      const students = await many(
        db,
        `select p.id as "personId", p.name, p.email,
                (select count(*) from submission s where s.assignment_id = $1 and s.student_id = p.id)::int as "versionCount",
                (select row_to_json(x) from (
                   select ${SUBMISSION_COLUMNS}, ${STAFF_LAYER_COLUMN} from submission s join assignment a on a.id = s.assignment_id
                    where s.assignment_id = $1 and s.student_id = p.id order by s.version desc limit 1) x) as latest
           from membership m join person p on p.id = m.person_id
          where m.course_id = $2 and m.role = 'student'
          order by p.name, p.email`,
        [assignmentId, a.courseId],
      );
      const proposal = await one<{ proposed_problems: string[] | null }>(db, 'select proposed_problems from assignment where id = $1', [assignmentId]);
      return { ...base, students, proposedProblems: proposal?.proposed_problems ?? null };
    });

    app.patch('/api/assignments/:assignmentId', async (req) => {
      requireInstructor(req);
      const { assignmentId } = req.params as { assignmentId: string };
      const body = parse(PatchBody, req.body);
      await tx(db, async (c) => {
        await c.query(
          `update assignment set title = coalesce($2, title), due_at = coalesce($3, due_at),
                  problems_confirmed_at = case when $4 then now() else problems_confirmed_at end,
                  proposed_problems = case when $4 or $5 then null else proposed_problems end
            where id = $1`,
          [assignmentId, body.title ?? null, body.dueAt ?? null, body.problems !== undefined, body.dismissProposal === true],
        );
        if (body.problems) await setProblems(c, assignmentId, body.problems);
      });
      return { ok: true };
    });

    // The optional problem set, as a PDF or as TeX compiled to one: upload slot, confirm, download.
    app.post('/api/assignments/:assignmentId/problem-set/upload', async (req) => {
      const a = requireInstructor(req);
      const { size, kind } = parse(SlotBody, req.body);
      if (size > (kind === 'tex' ? config.maxTexBytes : config.maxUploadBytes)) throw badRequest('File is too large');
      const { assignmentId } = req.params as { assignmentId: string };
      const key = `courses/${a.courseId}/assignments/${assignmentId}/problem-set/${randomUUID()}.${kind}`;
      const contentType = kind === 'tex' ? 'text/x-tex' : 'application/pdf';
      const url = await storage.presignPut(key, { contentType, contentLength: size });
      return { key, url, headers: { 'content-type': contentType } };
    });

    app.post('/api/assignments/:assignmentId/problem-set', async (req) => {
      const a = requireInstructor(req);
      const { assignmentId } = req.params as { assignmentId: string };
      const { key, kind } = parse(KeyBody, req.body);
      if (!key.startsWith(`courses/${a.courseId}/assignments/${assignmentId}/problem-set/`) || !key.endsWith(`.${kind}`)) {
        throw badRequest('Bad key');
      }
      if (!(await storage.head(key))) throw badRequest('Upload not found');
      const head = await storage.readRange(key, 0, 8191);
      if (kind === 'tex') {
        if (!looksLikeText(head)) throw badRequest('That file is not TeX source');
        // Students see no problem set until it compiles (compile-problem-set in the worker).
        await db.query(
          `update assignment set problem_set_source_key = $2, problem_set_key = null, problem_set_state = 'compiling',
                  problem_set_log_key = null, proposed_problems = null where id = $1`,
          [assignmentId, key],
        );
        await jobs.send('compile-problem-set', { assignmentId, sourceKey: key }, { key: `compile-ps:${key}` });
        return { ok: true, state: 'compiling' };
      }
      if (!looksLikePdf(head)) throw badRequest('That file is not a PDF');
      await db.query(
        `update assignment set problem_set_key = $2, problem_set_source_key = null, problem_set_state = 'ready',
                problem_set_log_key = null, proposed_problems = null where id = $1`,
        [assignmentId, key],
      );
      // With AI on, propose the problem list from the PDF for the instructor to confirm.
      const ai = await one<{ ai_enabled: boolean }>(db, 'select ai_enabled from course where id = $1', [a.courseId]);
      if (ai?.ai_enabled) await jobs.send('extract-problems', { assignmentId }, { key: `extract:${assignmentId}:${key}` });
      return { ok: true, state: 'ready' };
    });

    /** Staff: the TeX source of a compiled problem set, and the log of its last compile. */
    app.get('/api/assignments/:assignmentId/problem-set/source', async (req, reply) => {
      requireStaff(req);
      const { assignmentId } = req.params as { assignmentId: string };
      const row = await one<{ problem_set_source_key: string | null; title: string }>(
        db,
        'select problem_set_source_key, title from assignment where id = $1',
        [assignmentId],
      );
      if (!row?.problem_set_source_key) throw notFound();
      return reply.redirect(
        await storage.presignGet(row.problem_set_source_key, { filename: `${row.title}.tex`, contentType: 'text/plain; charset=utf-8' }),
      );
    });

    app.get('/api/assignments/:assignmentId/problem-set/log', async (req, reply) => {
      requireStaff(req);
      const { assignmentId } = req.params as { assignmentId: string };
      const row = await one<{ problem_set_log_key: string | null }>(db, 'select problem_set_log_key from assignment where id = $1', [
        assignmentId,
      ]);
      if (!row?.problem_set_log_key) throw notFound();
      reply.type('text/plain; charset=utf-8');
      return Buffer.from(await storage.getBytes(row.problem_set_log_key));
    });

    app.get('/api/assignments/:assignmentId/problem-set', async (req, reply) => {
      const { assignmentId } = req.params as { assignmentId: string };
      const row = await one<{ problem_set_key: string | null; title: string }>(
        db,
        'select problem_set_key, title from assignment where id = $1',
        [assignmentId],
      );
      if (!row?.problem_set_key) throw notFound();
      return reply.redirect(
        await storage.presignGet(row.problem_set_key, { filename: `${row.title}.pdf`, contentType: 'application/pdf' }),
      );
    });
  };
}
