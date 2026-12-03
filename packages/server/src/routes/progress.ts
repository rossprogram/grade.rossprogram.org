import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authOf, requireInstructor, requireStaff } from '../access.ts';
import type { Deps } from '../app.ts';
import { many, type Queryable } from '../db.ts';
import { forbidden, parse } from '../http.ts';

// Progress and needs attention (ARCHITECTURE.md §8): read-only queries over
// relational tables and projections. Nothing is materialised, so an item
// disappears the moment its cause does.

export type AttentionReason = 'processing-failed' | 'not-started' | 'draft-untouched' | 'resubmitted' | 'stuck' | 'unanswered';

export type AttentionItem = {
  reason: AttentionReason;
  detail: string;
  since: Date;
  courseId: string;
  courseTitle: string;
  assignmentId: string;
  assignmentTitle: string;
  studentName: string;
  studentId: string;
  /** The student's latest submission, if any (a student can write before submitting). */
  submissionId: string | null;
};

/** Each student's latest submission, with what §8 needs to judge it. */
type LatestRow = {
  submission_id: string;
  version: number;
  submitted_at: Date;
  processing_state: 'pending' | 'ready' | 'failed';
  processing_error: string | null;
  source_kind: 'pdf' | 'tex';
  student_id: string;
  student_name: string;
  assignment_id: string;
  assignment_title: string;
  due_at: Date;
  course_id: string;
  course_title: string;
  not_started_days: number;
  draft_untouched_days: number;
  returned_at: Date | null;
  last_edit_at: Date | null;
  grader_id: string | null;
  grader_name: string | null;
  stuck_reason: string | null;
  stuck_by_name: string | null;
  stuck_at: Date | null;
  earlier_returned: boolean;
};

async function latestSubmissions(db: Queryable, where: { courseIds?: string[]; assignmentId?: string }): Promise<LatestRow[]> {
  return many<LatestRow>(
    db,
    `with latest as (
       select distinct on (s.assignment_id, s.student_id) s.*
         from submission s join assignment a on a.id = s.assignment_id
        where ($1::uuid[] is null or a.course_id = any($1)) and ($2::uuid is null or a.id = $2)
        order by s.assignment_id, s.student_id, s.version desc)
     select l.id as submission_id, l.version, l.submitted_at, l.processing_state, l.processing_error, l.source_kind,
            p.id as student_id, coalesce(nullif(p.name, ''), p.email) as student_name,
            a.id as assignment_id, a.title as assignment_title, a.due_at,
            c.id as course_id, c.title as course_title, c.not_started_days, c.draft_untouched_days,
            f.returned_at, f.last_edit_at, g.id as grader_id, coalesce(nullif(g.name, ''), g.email) as grader_name,
            f.stuck_reason, coalesce(nullif(sb.name, ''), sb.email) as stuck_by_name, f.stuck_at,
            exists (select 1 from submission e join feedback_layer ef on ef.submission_id = e.id
                     where e.assignment_id = l.assignment_id and e.student_id = l.student_id
                       and e.version < l.version and ef.returned_at is not null) as earlier_returned
       from latest l
       join assignment a on a.id = l.assignment_id
       join course c on c.id = a.course_id
       join person p on p.id = l.student_id
       join membership m on m.course_id = c.id and m.person_id = p.id and m.role = 'student'
       left join feedback_layer f on f.submission_id = l.id
       left join person g on g.id = f.claimed_by
       left join person sb on sb.id = f.stuck_by`,
    [where.courseIds ?? null, where.assignmentId ?? null],
  );
}

const DAY = 86400_000;
const days = (ms: number) => Math.floor(ms / DAY);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The reasons a latest submission needs attention, most urgent first. */
export function reasonsFor(r: LatestRow, now = Date.now()): { reason: AttentionReason; detail: string; since: Date }[] {
  const out: { reason: AttentionReason; detail: string; since: Date }[] = [];
  if (r.stuck_reason) {
    out.push({ reason: 'stuck', detail: `${r.stuck_by_name ?? 'A grader'} is stuck: “${r.stuck_reason}”`, since: r.stuck_at ?? r.submitted_at });
  }
  if (r.processing_state === 'failed') {
    const what = r.source_kind === 'tex' ? 'TeX did not compile' : 'The PDF could not be read';
    out.push({ reason: 'processing-failed', detail: `${what}. The student can upload a different file.`, since: r.submitted_at });
  }
  if (!r.returned_at && r.earlier_returned) {
    out.push({ reason: 'resubmitted', detail: `Resubmitted (version ${r.version}) after feedback was returned.`, since: r.submitted_at });
  }
  if (!r.returned_at && r.last_edit_at && now - r.last_edit_at.getTime() > r.draft_untouched_days * DAY) {
    out.push({
      reason: 'draft-untouched',
      detail: `Draft by ${r.grader_name ?? 'a grader'} untouched for ${plural(days(now - r.last_edit_at.getTime()), 'day')}.`,
      since: r.last_edit_at,
    });
  }
  if (!r.returned_at && !r.last_edit_at && r.processing_state !== 'failed' && now - r.due_at.getTime() > r.not_started_days * DAY) {
    out.push({
      reason: 'not-started',
      detail: `Not started, ${plural(days(now - Math.max(r.due_at.getTime(), r.submitted_at.getTime())), 'day')} after it came in.`,
      since: new Date(Math.max(r.due_at.getTime(), r.submitted_at.getTime())),
    });
  }
  return out;
}

export async function attention(db: Queryable, where: { courseIds?: string[]; assignmentId?: string }): Promise<AttentionItem[]> {
  const rows = await latestSubmissions(db, where);
  const items: AttentionItem[] = [];
  for (const r of rows) {
    for (const x of reasonsFor(r)) {
      items.push({
        ...x,
        courseId: r.course_id,
        courseTitle: r.course_title,
        assignmentId: r.assignment_id,
        assignmentTitle: r.assignment_title,
        studentName: r.student_name,
        studentId: r.student_id,
        submissionId: r.submission_id,
      });
    }
  }
  for (const u of await unanswered(db, where)) {
    items.push({
      reason: 'unanswered',
      detail: `Message with no staff reply: “${u.body.length > 80 ? `${u.body.slice(0, 80)}…` : u.body}”`,
      since: u.at,
      courseId: u.course_id,
      courseTitle: u.course_title,
      assignmentId: u.assignment_id,
      assignmentTitle: u.assignment_title,
      studentName: u.student_name,
      studentId: u.student_id,
      submissionId: u.submission_id,
    });
  }
  return items.sort((a, b) => a.since.getTime() - b.since.getTime());
}

/** Threads whose latest message is from the student (§8). */
async function unanswered(db: Queryable, where: { courseIds?: string[]; assignmentId?: string }) {
  return many<{
    body: string;
    at: Date;
    course_id: string;
    course_title: string;
    assignment_id: string;
    assignment_title: string;
    student_id: string;
    student_name: string;
    submission_id: string | null;
  }>(
    db,
    `select last.body, last.created_at as at, c.id as course_id, c.title as course_title, a.id as assignment_id,
            a.title as assignment_title, t.student_id, coalesce(nullif(p.name, ''), p.email) as student_name,
            (select s.id from submission s where s.assignment_id = a.id and s.student_id = t.student_id order by s.version desc limit 1) as submission_id
       from thread t
       join assignment a on a.id = t.assignment_id
       join course c on c.id = a.course_id
       join person p on p.id = t.student_id
       join lateral (select m.body, m.created_at, m.author_id from message m where m.thread_id = t.id order by m.created_at desc limit 1) last on true
      where last.author_id = t.student_id
        and ($1::uuid[] is null or c.id = any($1)) and ($2::uuid is null or a.id = $2)`,
    [where.courseIds ?? null, where.assignmentId ?? null],
  );
}

const Thresholds = z.object({
  notStartedDays: z.number().int().min(0).max(60).optional(),
  draftUntouchedDays: z.number().int().min(0).max(60).optional(),
  aiEnabled: z.boolean().optional(),
  /** The program's last day (YYYY-MM-DD), or null to use the last due date. */
  endsOn: z.iso.date().nullable().optional(),
});

export function progressRoutes({ db }: Deps) {
  return async (app: FastifyInstance) => {
    /** The instructor's grid for one assignment (mock: "Progress grid"). */
    app.get('/api/assignments/:assignmentId/progress', async (req) => {
      requireStaff(req);
      const { assignmentId } = req.params as { assignmentId: string };
      const latest = await latestSubmissions(db, { assignmentId });
      const bySubmission = new Map(latest.map((r) => [r.submission_id, r]));
      const cells = await many<{ submission_id: string; problem_id: string; fb: boolean; rev: boolean }>(
        db,
        `select f.submission_id, p.id as problem_id,
                exists (select 1 from note n where n.layer_id = f.id and n.problem_id = p.id and btrim(n.body) <> '') as fb,
                exists (select 1 from problem_review r where r.layer_id = f.id and r.problem_id = p.id) as rev
           from feedback_layer f join submission s on s.id = f.submission_id join problem p on p.assignment_id = s.assignment_id
          where f.submission_id = any($1::uuid[])`,
        [[...bySubmission.keys()]],
      );
      const cellMap = new Map<string, Record<string, 'feedback' | 'reviewed' | 'none'>>();
      for (const c of cells) {
        const m = cellMap.get(c.submission_id) ?? {};
        m[c.problem_id] = c.fb ? 'feedback' : c.rev ? 'reviewed' : 'none';
        cellMap.set(c.submission_id, m);
      }
      const roster = await many<{ id: string; name: string }>(
        db,
        `select p.id, coalesce(nullif(p.name, ''), p.email) as name
           from membership m join person p on p.id = m.person_id join assignment a on a.course_id = m.course_id
          where a.id = $1 and m.role = 'student' order by p.name, p.email`,
        [assignmentId],
      );
      const latestByStudent = new Map(latest.map((r) => [r.student_id, r]));
      const waitingReply = new Map((await unanswered(db, { assignmentId })).map((u) => [u.student_id, u]));
      const now = Date.now();
      const replyNeeded = (studentId: string) =>
        waitingReply.has(studentId) ? [{ reason: 'unanswered', detail: 'Message with no staff reply.' }] : [];
      const students = roster.map((p) => {
        const r = latestByStudent.get(p.id);
        if (!r) return { personId: p.id, name: p.name, submissionId: null, state: 'not-submitted' as const, cells: {}, attention: replyNeeded(p.id) };
        return {
          personId: p.id,
          name: p.name,
          submissionId: r.submission_id,
          version: r.version,
          late: r.submitted_at > r.due_at,
          processingState: r.processing_state,
          state: r.returned_at ? ('returned' as const) : r.last_edit_at ? ('drafted' as const) : ('submitted' as const),
          idleDays: r.last_edit_at && !r.returned_at ? days(now - r.last_edit_at.getTime()) : null,
          grader: r.grader_name,
          cells: cellMap.get(r.submission_id) ?? {},
          attention: [...reasonsFor(r, now).map((x) => ({ reason: x.reason, detail: x.detail })), ...replyNeeded(p.id)],
        };
      });
      const waiting = latest.filter((r) => !r.returned_at).map((r) => r.submitted_at.getTime());
      const graders = new Map<string, { name: string; returned: number; drafted: number }>();
      for (const r of latest) {
        if (!r.grader_id) continue;
        const g = graders.get(r.grader_id) ?? { name: r.grader_name ?? '', returned: 0, drafted: 0 };
        if (r.returned_at) g.returned++;
        else if (r.last_edit_at) g.drafted++;
        graders.set(r.grader_id, g);
      }
      return {
        students,
        counts: {
          students: roster.length,
          submitted: students.filter((s) => s.state !== 'not-submitted').length,
          returned: students.filter((s) => s.state === 'returned').length,
          drafted: students.filter((s) => s.state === 'drafted').length,
          notStarted: students.filter((s) => s.state === 'submitted').length,
          attention: students.filter((s) => s.attention.length > 0).length,
          oldestWaitingDays: waiting.length ? days(now - Math.min(...waiting)) : null,
        },
        graders: [...graders.values()].sort((a, b) => b.returned + b.drafted - (a.returned + a.drafted)),
      };
    });

    /** Needs attention for one course: its staff see it. */
    app.get('/api/courses/:courseId/attention', async (req) => {
      const a = requireStaff(req);
      return attention(db, { courseIds: [a.courseId] });
    });

    /** Needs attention across every course: the superuser's view. */
    app.get('/api/attention', async (req) => {
      if (!authOf(req).person.is_superuser) throw forbidden();
      return attention(db, {});
    });

    /** Course settings: thresholds for instructors; the AI switch only for the superuser (policy question, §5.4). */
    app.get('/api/courses/:courseId/settings', async (req) => {
      const a = requireInstructor(req);
      return (
        await many(
          db,
          `select title, macro_preamble as "macroPreamble", not_started_days as "notStartedDays",
                  draft_untouched_days as "draftUntouchedDays", ai_enabled as "aiEnabled",
                  to_char(ends_on, 'YYYY-MM-DD') as "endsOn", to_char(course_ends_on(id), 'YYYY-MM-DD') as "effectiveEndsOn",
                  to_char(course_ends_on(id) + interval '12 months', 'YYYY-MM-DD') as "accessEndsOn",
                  to_char(course_ends_on(id) + interval '2 years', 'YYYY-MM-DD') as "deletedOn"
             from course where id = $1`,
          [a.courseId],
        )
      )[0];
    });

    app.patch('/api/courses/:courseId/settings', async (req) => {
      const a = requireInstructor(req);
      const body = parse(Thresholds, req.body);
      if (body.aiEnabled !== undefined && !a.superuser) throw forbidden('Only the superuser can turn on AI features');
      await db.query(
        `update course set not_started_days = coalesce($2, not_started_days),
                draft_untouched_days = coalesce($3, draft_untouched_days), ai_enabled = coalesce($4, ai_enabled),
                ends_on = case when $5 then $6::date else ends_on end
          where id = $1`,
        [a.courseId, body.notStartedDays ?? null, body.draftUntouchedDays ?? null, body.aiEnabled ?? null, body.endsOn !== undefined, body.endsOn ?? null],
      );
      return { ok: true };
    });
  };
}
