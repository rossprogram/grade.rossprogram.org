import { feedbackReadyEmail } from '../emails.ts';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { reviewsOf } from '@grade/shared';
import { accessOf, authOf, isStaff, requireStaff } from '../access.ts';
import type { Deps } from '../app.ts';
import { many, one, type Queryable } from '../db.ts';
import { notFound, parse } from '../http.ts';
import { bufferMessages, CLOSE_FORBIDDEN } from '../layers/host.ts';

/** One feedback layer per submission, created on first staff open (§2). */
export async function ensureLayer(db: Queryable, submissionId: string): Promise<string> {
  const row = await one<{ id: string }>(
    db,
    `insert into feedback_layer (submission_id) values ($1)
     on conflict (submission_id) do update set submission_id = excluded.submission_id
     returning id`,
    [submissionId],
  );
  return row!.id;
}

type SubmissionRow = {
  id: string;
  student_id: string;
  assignment_id: string;
  layer_id: string | null;
  returned_at: Date | null;
};

async function submissionWithLayer(db: Queryable, submissionId: string) {
  return one<SubmissionRow>(
    db,
    `select s.id, s.student_id, s.assignment_id, l.id as layer_id, l.returned_at
       from submission s left join feedback_layer l on l.submission_id = s.id where s.id = $1`,
    [submissionId],
  );
}

const StuckBody = z.object({ reason: z.string().trim().max(500).nullable() });

export function makeReturn({ db, layers, jobs, config }: Pick<Deps, 'db' | 'layers' | 'jobs' | 'config'>) {
  /**
   * Return a layer (§4.4): mark every problem not yet marked as reviewed,
   * force a projection, set returned_at, and email the student the first time.
   */
  async function returnSubmission(submissionId: string, by: string): Promise<{ returnedAt: Date; emailed: boolean }> {
    const layerId = await ensureLayer(db, submissionId);
    const problems = await many<{ id: string }>(
      db,
      'select p.id from problem p join submission s on s.assignment_id = p.assignment_id where s.id = $1',
      [submissionId],
    );
    await layers.change(layerId, (doc) => {
      const reviews = reviewsOf(doc);
      for (const p of problems) if (!reviews.has(p.id)) reviews.set(p.id, { by, at: Date.now() });
    });
    const r = await one<{ returned_at: Date; first: boolean; email: string; title: string; course: string; assignment_id: string }>(
      db,
      `with prev as (select returned_at from feedback_layer where id = $1)
       update feedback_layer l set returned_at = coalesce(l.returned_at, now()), returned_by = coalesce(l.returned_by, $2)
         from submission s, person p, assignment a, course c, prev
        where l.id = $1 and s.id = l.submission_id and p.id = s.student_id and a.id = s.assignment_id and c.id = a.course_id
        returning l.returned_at, prev.returned_at is null as first, p.email, a.title, c.title as course, a.id as assignment_id`,
      [layerId, by],
    );
    // Later edits to a returned layer show live and send no email (§4.4).
    if (r!.first) {
      await jobs.send(
        'send-email',
        feedbackReadyEmail({ publicUrl: config.publicUrl, help: config.mail.help }, r!.email, { id: r!.assignment_id, title: r!.title, course: r!.course }),
        { key: `return:${layerId}` },
      );
    }
    return { returnedAt: r!.returned_at, emailed: r!.first };
  }
  return returnSubmission;
}

export function feedbackRoutes(deps: Deps) {
  const { db, layers } = deps;
  const returnSubmission = makeReturn(deps);

  return async (app: FastifyInstance) => {
    /**
     * The live layer over WebSocket (§4.2): staff read and write; the owning
     * student reads, and only once it is returned. Nobody else gets in.
     */
    app.get('/api/submissions/:submissionId/layer', { websocket: true }, async (socket, req) => {
      const early = bufferMessages(socket);
      const access = accessOf(req);
      const auth = authOf(req);
      const { submissionId } = req.params as { submissionId: string };
      const s = await submissionWithLayer(db, submissionId);
      const staff = isStaff(access);
      let layerId: string | null = null;
      if (staff) layerId = s!.layer_id ?? (await ensureLayer(db, submissionId));
      else if (s!.student_id === auth.person.id && s!.returned_at) layerId = s!.layer_id;
      if (!layerId) {
        socket.close(CLOSE_FORBIDDEN, 'not available');
        return;
      }
      await layers.join(
        layerId,
        socket,
        { person: auth.person.id, readOnly: !staff || auth.readOnly, sessionId: auth.sessionId, courseId: access.courseId },
        early,
      );
    });

    /** Everything the grading view needs besides the document itself. */
    app.get('/api/submissions/:submissionId/grading', async (req) => {
      requireStaff(req);
      const { submissionId } = req.params as { submissionId: string };
      await ensureLayer(db, submissionId);
      const info = await one<{ assignmentId: string }>(
        db,
        `select s.id, s.version, s.page_count as "pageCount", s.processing_state as "processingState",
                s.source_kind as "sourceKind", s.submitted_at as "submittedAt", s.submitted_at > a.due_at as late,
                s.assignment_id as "assignmentId",
                json_build_object('id', st.id, 'name', st.name, 'email', st.email) as student,
                json_build_object('id', a.id, 'title', a.title, 'dueAt', a.due_at, 'courseId', c.id,
                                  'courseTitle', c.title, 'macroPreamble', c.macro_preamble) as assignment,
                json_build_object('id', l.id, 'returnedAt', l.returned_at, 'lastEditAt', l.last_edit_at,
                  'claimedBy', case when cb.id is null then null else json_build_object('id', cb.id, 'name', coalesce(nullif(cb.name, ''), cb.email)) end,
                  'stuck', case when l.stuck_reason is null then null else json_build_object('reason', l.stuck_reason, 'by', coalesce(nullif(sb.name, ''), sb.email), 'at', l.stuck_at) end
                ) as layer,
                (select count(*) from submission v where v.assignment_id = s.assignment_id and v.student_id = s.student_id)::int as "versionCount"
           from submission s
           join assignment a on a.id = s.assignment_id
           join course c on c.id = a.course_id
           join person st on st.id = s.student_id
           join feedback_layer l on l.submission_id = s.id
           left join person cb on cb.id = l.claimed_by
           left join person sb on sb.id = l.stuck_by
          where s.id = $1`,
        [submissionId],
      );
      const problems = await many(db, 'select id, position, label from problem where assignment_id = $1 order by position', [
        info!.assignmentId,
      ]);
      // The queue: every student's latest submission, by name, for prev/next.
      const queue = await many(
        db,
        `select distinct on (p.name, p.email, s.student_id) s.id as "submissionId", coalesce(nullif(p.name, ''), p.email) as name,
                case when l.returned_at is not null then 'returned' when l.last_edit_at is not null then 'drafted' else 'submitted' end as state
           from submission s join person p on p.id = s.student_id left join feedback_layer l on l.submission_id = s.id
          where s.assignment_id = $1
          order by p.name, p.email, s.student_id, s.version desc`,
        [info!.assignmentId],
      );
      const me = authOf(req).person;
      return { ...info, problems, queue, me: { id: me.id, name: me.name || me.email } };
    });

    app.post('/api/submissions/:submissionId/return', async (req) => {
      requireStaff(req);
      const { submissionId } = req.params as { submissionId: string };
      return returnSubmission(submissionId, authOf(req).person.id);
    });

    /** Return every drafted layer on students' latest submissions; one email each. */
    app.post('/api/assignments/:assignmentId/return-all', async (req) => {
      requireStaff(req);
      const { assignmentId } = req.params as { assignmentId: string };
      const drafted = await many<{ id: string }>(
        db,
        `select x.id from (
           select distinct on (s.student_id) s.id, l.returned_at, l.last_edit_at
             from submission s left join feedback_layer l on l.submission_id = s.id
            where s.assignment_id = $1 order by s.student_id, s.version desc) x
          where x.last_edit_at is not null and x.returned_at is null`,
        [assignmentId],
      );
      for (const s of drafted) await returnSubmission(s.id, authOf(req).person.id);
      return { returned: drafted.length };
    });

    /** "Take over": the claim is only a label in the queue; it never restricts editing. */
    app.post('/api/submissions/:submissionId/claim', async (req) => {
      requireStaff(req);
      const { submissionId } = req.params as { submissionId: string };
      const layerId = await ensureLayer(db, submissionId);
      await db.query('update feedback_layer set claimed_by = $2, claimed_at = now() where id = $1', [layerId, authOf(req).person.id]);
      return { ok: true };
    });

    app.post('/api/submissions/:submissionId/stuck', async (req) => {
      requireStaff(req);
      const { submissionId } = req.params as { submissionId: string };
      const { reason } = parse(StuckBody, req.body);
      const layerId = await ensureLayer(db, submissionId);
      await db.query(
        `update feedback_layer set stuck_reason = $2, stuck_by = case when $2::text is null then null else $3::uuid end,
                stuck_at = case when $2::text is null then null else now() end where id = $1`,
        [layerId, reason || null, authOf(req).person.id],
      );
      return { ok: true };
    });

    /**
     * Returned feedback as a list, from the projection: staff, or the owning
     * student once returned (canReadFeedback, §3). Ink and pins come over the
     * read-only WebSocket.
     */
    app.get('/api/submissions/:submissionId/feedback', async (req) => {
      const access = accessOf(req);
      const { submissionId } = req.params as { submissionId: string };
      const s = await submissionWithLayer(db, submissionId);
      const staff = isStaff(access);
      if (!staff && (s!.student_id !== authOf(req).person.id || !s!.returned_at)) throw notFound();
      if (!s!.layer_id) return { returnedAt: null, notes: [], reviewed: [], inked: [] };
      const notes = await many(
        db,
        `select n.note_id as id, n.anchor_kind as "anchorKind", n.problem_id as "problemId", n.page, n.x, n.y, n.body,
                n.created_at as "createdAt", coalesce(nullif(p.name, ''), p.email) as "authorName"
           from note n left join person p on p.id = n.author_id
          where n.layer_id = $1 and btrim(n.body) <> '' order by n.created_at, n.note_id`,
        [s!.layer_id],
      );
      const reviewed = (await many<{ problem_id: string }>(db, 'select problem_id from problem_review where layer_id = $1', [s!.layer_id])).map(
        (r) => r.problem_id,
      );
      // Problems with ink in their regions, and the first page it's on.
      const inked = await many<{ problemId: string; page: number }>(
        db,
        `select problem_id as "problemId", min(page)::int as page from ink_problem
          where layer_id = $1 and problem_id is not null group by problem_id`,
        [s!.layer_id],
      );
      return { returnedAt: s!.returned_at, notes, reviewed, inked };
    });
  };
}
