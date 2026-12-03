import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { many, one } from '../src/db.ts';
import { login, PDF, seed, setup, type Client, type Ctx } from './helpers.ts';

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let inst: Client, grader: Client, ada: Client, ben: Client, su: Client;
let problems: string[];

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
  [inst, grader, ada, ben, su] = await Promise.all(
    ['inst@x.test', 'grader@x.test', 'ada@x.test', 'ben@x.test', 'blaze@x.test'].map((e) => login(ctx, e)),
  );
  for (const label of ['1', '2', '3']) {
    await ctx.db.query('insert into problem (assignment_id, position, label) values ($1, $2, $3)', [ids.assignmentId, Number(label), label]);
  }
  problems = (await many<{ id: string }>(ctx.db, 'select id from problem where assignment_id = $1 order by position', [ids.assignmentId])).map((r) => r.id);
});
afterAll(() => ctx.close());

async function submit(c: Client) {
  const slot = (await c.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'a.pdf' })).json();
  await ctx.storage.put(slot.key, PDF);
  const id = (await c.post(`/api/assignments/${ids.assignmentId}/submissions`, { key: slot.key, kind: 'pdf', name: 'a.pdf' })).json().id as string;
  await ctx.db.query(`update submission set processing_state = 'ready', page_count = 1 where id = $1`, [id]);
  return id;
}

/** A layer with a projected note and review mark, as grading would leave it. */
async function drafted(submissionId: string, opts: { note?: string; reviewed?: string; daysAgo?: number } = {}) {
  const layer = (await one<{ id: string }>(
    ctx.db,
    `insert into feedback_layer (submission_id, claimed_by, last_edit_at) values ($1, $2, now() - make_interval(days => $3))
     on conflict (submission_id) do update set last_edit_at = excluded.last_edit_at, claimed_by = excluded.claimed_by returning id`,
    [submissionId, ids.grader, opts.daysAgo ?? 0],
  ))!.id;
  if (opts.note) {
    await ctx.db.query(
      `insert into note (layer_id, note_id, author_id, anchor_kind, problem_id, body, created_at) values ($1, 'n1', $2, 'problem', $3, 'Check this', now())`,
      [layer, ids.grader, opts.note],
    );
  }
  if (opts.reviewed) {
    await ctx.db.query('insert into problem_review (layer_id, problem_id, reviewed_by, reviewed_at) values ($1, $2, $3, now())', [layer, opts.reviewed, ids.grader]);
  }
  return layer;
}

const reasons = async (c: Client, path = `/api/courses/${ids.courseId}/attention`) =>
  ((await c.get(path)).json() as { reason: string; studentName: string }[]).map((x) => `${x.studentName}:${x.reason}`).sort();

describe('progress grid', () => {
  let adaSub: string;
  it('shows each student’s squares, status and grader, and the header counts', async () => {
    adaSub = await submit(ada);
    await drafted(adaSub, { note: problems[0], reviewed: problems[1] });
    const r = (await inst.get(`/api/assignments/${ids.assignmentId}/progress`)).json();
    const a = r.students.find((s: { name: string }) => s.name === 'Ada');
    expect(a.state).toBe('drafted');
    expect(a.grader).toBe('Grader');
    expect(a.cells).toEqual({ [problems[0]!]: 'feedback', [problems[1]!]: 'reviewed', [problems[2]!]: 'none' });
    expect(r.students.find((s: { name: string }) => s.name === 'Ben').state).toBe('not-submitted');
    expect(r.counts).toMatchObject({ students: 2, submitted: 1, drafted: 1, returned: 0, notStarted: 0, oldestWaitingDays: 0 });
    expect(r.graders).toEqual([{ name: 'Grader', returned: 0, drafted: 1 }]);
  });

  it('is for staff only', async () => {
    expect((await ada.get(`/api/assignments/${ids.assignmentId}/progress`)).statusCode).toBe(403);
    expect((await grader.get(`/api/assignments/${ids.assignmentId}/progress`)).statusCode).toBe(200);
  });
});

describe('needs attention', () => {
  it('starts empty for fresh work', async () => {
    expect(await reasons(inst)).toEqual([]);
  });

  it('flags a stuck grader, and forgets it once cleared', async () => {
    const sub = (await one<{ id: string }>(ctx.db, `select id from submission where student_id = $1 order by version desc limit 1`, [ids.ada]))!.id;
    await grader.post(`/api/submissions/${sub}/stuck`, { reason: 'Page 2 is unreadable' });
    const items = (await inst.get(`/api/courses/${ids.courseId}/attention`)).json();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ reason: 'stuck', studentName: 'Ada', detail: 'Grader is stuck: “Page 2 is unreadable”' });
    await grader.post(`/api/submissions/${sub}/stuck`, { reason: null });
    expect(await reasons(inst)).toEqual([]);
  });

  it('flags a draft left untouched past the course threshold', async () => {
    const sub = (await one<{ id: string }>(ctx.db, `select id from submission where student_id = $1 order by version desc limit 1`, [ids.ada]))!.id;
    await drafted(sub, { daysAgo: 5 });
    expect(await reasons(inst)).toEqual(['Ada:draft-untouched']);
    // Raising the threshold clears it.
    await inst.req('PATCH', `/api/courses/${ids.courseId}/settings`, { draftUntouchedDays: 7 });
    expect(await reasons(inst)).toEqual([]);
    await inst.req('PATCH', `/api/courses/${ids.courseId}/settings`, { draftUntouchedDays: 3 });
  });

  it('flags work not started some days after the due date', async () => {
    await submit(ben);
    await ctx.db.query(`update assignment set due_at = now() - interval '10 days' where id = $1`, [ids.assignmentId]);
    await ctx.db.query(`update submission set submitted_at = now() - interval '11 days' where student_id = $1`, [ids.ben]);
    expect(await reasons(inst)).toEqual(['Ada:draft-untouched', 'Ben:not-started']);
    await ctx.db.query(`update assignment set due_at = now() + interval '1 day' where id = $1`, [ids.assignmentId]);
    await ctx.db.query(`update submission set submitted_at = now() where student_id = $1`, [ids.ben]);
  });

  it('flags a file that could not be processed', async () => {
    await ctx.db.query(`update submission set processing_state = 'failed' where student_id = $1`, [ids.ben]);
    expect(await reasons(inst)).toContain('Ben:processing-failed');
    await ctx.db.query(`update submission set processing_state = 'ready' where student_id = $1`, [ids.ben]);
  });

  it('flags a resubmission after return', async () => {
    const sub = (await one<{ id: string }>(ctx.db, `select id from submission where student_id = $1 order by version desc limit 1`, [ids.ada]))!.id;
    await grader.post(`/api/submissions/${sub}/return`);
    expect(await reasons(inst)).not.toContain('Ada:resubmitted');
    await submit(ada);
    expect(await reasons(inst)).toContain('Ada:resubmitted');
  });

  it('shows course staff their course, the superuser every course, and students nothing', async () => {
    expect((await grader.get(`/api/courses/${ids.courseId}/attention`)).statusCode).toBe(200);
    expect((await ada.get(`/api/courses/${ids.courseId}/attention`)).statusCode).toBe(403);
    expect((await inst.get('/api/attention')).statusCode).toBe(403);
    expect(await reasons(su, '/api/attention')).toContain('Ada:resubmitted');
  });
});

describe('course settings', () => {
  it('lets instructors set thresholds, and only the superuser switch on AI', async () => {
    expect((await grader.req('PATCH', `/api/courses/${ids.courseId}/settings`, { notStartedDays: 5 })).statusCode).toBe(403);
    expect((await inst.req('PATCH', `/api/courses/${ids.courseId}/settings`, { notStartedDays: 5 })).statusCode).toBe(200);
    expect((await inst.req('PATCH', `/api/courses/${ids.courseId}/settings`, { aiEnabled: true })).statusCode).toBe(403);
    expect((await su.req('PATCH', `/api/courses/${ids.courseId}/settings`, { aiEnabled: true })).statusCode).toBe(200);
    expect((await inst.get(`/api/courses/${ids.courseId}/settings`)).json()).toMatchObject({ notStartedDays: 5, aiEnabled: true });
  });
});
