import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { many, one } from '../src/db.ts';
import { coursePrefix, purgeExpired } from '../src/retention.ts';
import { Client, login, PDF, seed, setup, type Ctx } from './helpers.ts';

// The privacy policy and terms make promises about time: access ends twelve
// months after the program, and course data is deleted two years after it.

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let ada: Client, inst: Client, blaze: Client;

const endCourse = (courseId: string, ago: string | null) =>
  ctx.db.query(`update course set ends_on = ${ago === null ? 'null' : `(now() - interval '${ago}')::date`} where id = $1`, [courseId]);

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
  [ada, inst, blaze] = await Promise.all(['ada@x.test', 'inst@x.test', 'blaze@x.test'].map((e) => login(ctx, e)));
});
afterAll(() => ctx.close());

describe('access ends twelve months after the program', () => {
  beforeEach(async () => {
    await endCourse(ids.courseId, null);
    await ctx.db.query(`update assignment set due_at = now() + interval '1 day' where id = $1`, [ids.assignmentId]);
  });

  it('is open eleven months after', async () => {
    await endCourse(ids.courseId, '11 months');
    expect((await ada.get(`/api/courses/${ids.courseId}`)).statusCode).toBe(200);
    expect((await ada.get('/api/me')).json().courses.map((c: { id: string }) => c.id)).toEqual([ids.courseId]);
  });

  it('is closed to members thirteen months after: the course, its work, the course list and signing in', async () => {
    await endCourse(ids.courseId, '13 months');
    for (const c of [ada, inst]) {
      expect((await c.get(`/api/courses/${ids.courseId}`)).statusCode).toBe(404);
      expect((await c.get(`/api/assignments/${ids.assignmentId}`)).statusCode).toBe(404);
      expect((await c.get('/api/me')).json().courses).toEqual([]);
    }
    ctx.mailer.sent = [];
    expect((await new Client(ctx).post('/api/auth/request', { email: 'ada@x.test' })).statusCode).toBe(200);
    expect(ctx.mailer.lastCodeFor('ada@x.test')).toBeUndefined();
    // Program administrators still can (to answer requests about it).
    expect((await blaze.get(`/api/courses/${ids.courseId}`)).statusCode).toBe(200);
  });

  it('counts from the last due date when no end date is set', async () => {
    await ctx.db.query(`update assignment set due_at = now() - interval '13 months' where id = $1`, [ids.assignmentId]);
    expect((await ada.get(`/api/courses/${ids.courseId}`)).statusCode).toBe(404);
  });

  it('leaves someone’s other courses open', async () => {
    await endCourse(ids.courseId, '13 months');
    await ctx.db.query(`insert into membership (course_id, person_id, role) values ($1, $2, 'student')`, [ids.otherCourseId, ids.ada]);
    try {
      expect((await ada.get('/api/me')).json().courses.map((c: { id: string }) => c.id)).toEqual([ids.otherCourseId]);
      ctx.mailer.sent = [];
      await new Client(ctx).post('/api/auth/request', { email: 'ada@x.test' });
      expect(ctx.mailer.lastCodeFor('ada@x.test')).toMatch(/^\d{6}$/);
    } finally {
      await ctx.db.query('delete from membership where course_id = $1 and person_id = $2', [ids.otherCourseId, ids.ada]);
    }
  });

  it('instructors set the end date and see what follows from it', async () => {
    expect((await inst.req('PATCH', `/api/courses/${ids.courseId}/settings`, { endsOn: '2026-07-24' })).statusCode).toBe(200);
    const s = (await inst.get(`/api/courses/${ids.courseId}/settings`)).json();
    expect(s).toMatchObject({ endsOn: '2026-07-24', accessEndsOn: '2027-07-24', deletedOn: '2028-07-24' });
    const g = await login(ctx, 'grader@x.test');
    expect((await g.req('PATCH', `/api/courses/${ids.courseId}/settings`, { endsOn: '2020-01-01' })).statusCode).toBe(403);
    await inst.req('PATCH', `/api/courses/${ids.courseId}/settings`, { endsOn: null });
    expect((await inst.get(`/api/courses/${ids.courseId}/settings`)).json().endsOn).toBeNull();
  });
});

describe('course data is deleted two years after the program', () => {
  /** A complete old course: roster, work, files, feedback, notes, messages. */
  async function oldCourse(title: string) {
    const c = (await one<{ id: string }>(ctx.db, 'insert into course (title) values ($1) returning id', [title]))!.id;
    const person = async (email: string) =>
      (await one<{ id: string }>(ctx.db, `insert into person (email) values ($1) returning id`, [email]))!.id;
    const student = await person(`student-${c}@x.test`);
    await ctx.db.query(
      `insert into membership (course_id, person_id, role) values ($1, $2, 'student'), ($1, $3, 'grader'), ($1, $4, 'instructor')`,
      [c, student, ids.grader, ids.superuser],
    );
    const a = (await one<{ id: string }>(ctx.db, `insert into assignment (course_id, title, due_at) values ($1, 'Old', now() - interval '3 years') returning id`, [c]))!.id;
    const prefix = coursePrefix(c);
    await ctx.storage.put(`${prefix}assignments/${a}/problem-set/ps.pdf`, PDF);
    const key = `${prefix}assignments/${a}/students/${student}/x/source.pdf`;
    await ctx.storage.put(key, PDF);
    const sub = (await one<{ id: string }>(
      ctx.db,
      `insert into submission (assignment_id, student_id, version, source_kind, source_key, pdf_key, byte_size, processing_state)
       values ($1, $2, 1, 'pdf', $3, $3, 1, 'ready') returning id`,
      [a, student, key],
    ))!.id;
    const layer = (await one<{ id: string }>(
      ctx.db,
      'insert into feedback_layer (submission_id, claimed_by, returned_by, returned_at) values ($1, $2, $2, now()) returning id',
      [sub, ids.grader],
    ))!.id;
    await ctx.db.query(`insert into ydoc_update (layer_id, update) values ($1, '\\x00')`, [layer]);
    const thread = (await one<{ id: string }>(ctx.db, 'insert into thread (assignment_id, student_id) values ($1, $2) returning id', [a, student]))!.id;
    await ctx.db.query(`insert into message (thread_id, author_id, body) values ($1, $2, 'hello'), ($1, $3, 'hi')`, [thread, student, ids.grader]);
    return { courseId: c, student, layer, prefix };
  }

  const counts = (courseId: string, student: string, layer: string) =>
    one(
      ctx.db,
      `select (select count(*) from course where id = $1)::int as course,
              (select count(*) from membership where course_id = $1)::int as roster,
              (select count(*) from submission where student_id = $2)::int as submissions,
              (select count(*) from feedback_layer where id = $3)::int as layers,
              (select count(*) from ydoc_update where layer_id = $3)::int as updates,
              (select count(*) from thread where student_id = $2)::int as threads,
              (select count(*) from message m join thread t on t.id = m.thread_id where t.student_id = $2)::int as messages,
              (select count(*) from person where id = $2)::int as student`,
      [courseId, student, layer],
    );

  it('deletes everything of a course past two years, its files, and people with no other course', async () => {
    const old = await oldCourse('Old');
    const kept = await oldCourse('Recent');
    await endCourse(old.courseId, '2 years 1 day');
    await endCourse(kept.courseId, '23 months');
    const otherFile = `${coursePrefix(ids.courseId)}assignments/${ids.assignmentId}/problem-set/keep.pdf`;
    await ctx.storage.put(otherFile, PDF);

    const r = await purgeExpired(ctx.db, ctx.storage);
    expect(r.courses).toEqual([old.courseId]);
    expect(r.files).toBe(2);
    expect(await counts(old.courseId, old.student, old.layer)).toEqual({
      course: 0, roster: 0, submissions: 0, layers: 0, updates: 0, threads: 0, messages: 0, student: 0,
    });
    expect([...ctx.storage.objects.keys()].filter((k) => k.startsWith(old.prefix))).toEqual([]);

    // The recent course, other courses' files, and people still in other courses are untouched.
    expect(await counts(kept.courseId, kept.student, kept.layer)).toEqual({
      course: 1, roster: 3, submissions: 1, layers: 1, updates: 1, threads: 1, messages: 2, student: 1,
    });
    expect(await ctx.storage.head(otherFile)).not.toBeNull();
    expect((await many(ctx.db, 'select 1 from person where id = any($1::uuid[])', [[ids.grader, ids.superuser]])).length).toBe(2);
    // Running again finds nothing more.
    expect((await purgeExpired(ctx.db, ctx.storage)).courses).toEqual([]);
  });

  it('a person can be deleted even after grading in other courses', async () => {
    const c = await oldCourse('Grader leaves');
    const g = (await one<{ id: string }>(ctx.db, `insert into person (email) values ('leaving@x.test') returning id`, []))!.id;
    await ctx.db.query('update feedback_layer set claimed_by = $2, returned_by = $2, stuck_by = $2 where id = $1', [c.layer, g]);
    await ctx.db.query('delete from person where id = $1', [g]);
    expect(await one(ctx.db, 'select claimed_by, returned_by, stuck_by from feedback_layer where id = $1', [c.layer])).toEqual({
      claimed_by: null, returned_by: null, stuck_by: null,
    });
  });

  it('removes expired sign-in codes and sessions unused for 180 days', async () => {
    await ctx.db.query(`insert into login_code (email, code_hash, expires_at) values ('ada@x.test', '\\x00', now() - interval '2 days')`);
    const s = await login(ctx, 'ben@x.test');
    await ctx.db.query(`update session set last_seen_at = now() - interval '181 days' where person_id = $1`, [ids.ben]);
    const r = await purgeExpired(ctx.db, ctx.storage);
    expect(r.codes).toBeGreaterThanOrEqual(1);
    expect(r.sessions).toBeGreaterThanOrEqual(1);
    expect((await s.get('/api/me')).statusCode).toBe(401);
  });
});
