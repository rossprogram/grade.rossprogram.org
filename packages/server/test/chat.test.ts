import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { many, one } from '../src/db.ts';
import { login, PDF, seed, setup, type Client, type Ctx } from './helpers.ts';

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let inst: Client, grader: Client, ada: Client, ben: Client, outsider: Client;
let problems: string[];

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
  [inst, grader, ada, ben, outsider] = await Promise.all(
    ['inst@x.test', 'grader@x.test', 'ada@x.test', 'ben@x.test', 'out@x.test'].map((e) => login(ctx, e)),
  );
  for (const label of ['1', '2']) {
    await ctx.db.query('insert into problem (assignment_id, position, label) values ($1, $2, $3)', [ids.assignmentId, Number(label), label]);
  }
  problems = (await many<{ id: string }>(ctx.db, 'select id from problem where assignment_id = $1 order by position', [ids.assignmentId])).map((r) => r.id);
});
afterAll(() => ctx.close());

const thread = (c: Client, student?: string) =>
  c.get(`/api/assignments/${ids.assignmentId}/thread${student ? `?student=${student}` : ''}`);
const say = (c: Client, body: string, student?: string) => c.post(`/api/assignments/${ids.assignmentId}/thread/messages`, { body, student });
const attention = async () => ((await inst.get(`/api/courses/${ids.courseId}/attention`)).json() as { reason: string; studentName: string }[]).map((x) => `${x.studentName}:${x.reason}`);

async function submit(c: Client) {
  const slot = (await c.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'set.pdf' })).json();
  await ctx.storage.put(slot.key, PDF);
  return (await c.post(`/api/assignments/${ids.assignmentId}/submissions`, { key: slot.key, kind: 'pdf', name: 'set.pdf' })).json().id as string;
}

describe('chat', () => {
  it('lets a student write before submitting, and flags it until staff reply', async () => {
    expect((await say(ada, 'Is problem 2 asking for all $n$ or just $n > 1$?')).statusCode).toBe(200);
    expect(await attention()).toEqual(['Ada:unanswered']);
    expect((await say(grader, 'All $n \\ge 1$.', ids.ada)).statusCode).toBe(200);
    expect(await attention()).toEqual([]);
  });

  it('shows staff the student’s thread as a timeline with submissions and returns', async () => {
    const sub = await submit(ada);
    await grader.post(`/api/submissions/${sub}/return`);
    await say(ada, 'Thanks!');
    const t = (await thread(inst, ids.ada)).json();
    expect(t.student.name).toBe('Ada');
    expect(t.items.map((i: { kind: string }) => i.kind)).toEqual(['message', 'message', 'submitted', 'returned', 'message']);
    expect(t.items[0]).toMatchObject({ byStudent: true, authorName: 'Ada' });
    expect(t.items[1]).toMatchObject({ byStudent: false, authorName: 'Grader' });
  });

  it('keeps each student to their own thread', async () => {
    // A student's ?student= is ignored: Ben always gets Ben's thread.
    const t = (await thread(ben, ids.ada)).json();
    expect(t.student.name).toBe('Ben');
    expect(t.items).toEqual([]);
    expect((await say(ben, 'hello', ids.ada)).statusCode).toBe(200);
    expect((await thread(ada)).json().items.some((i: { body: string }) => i.body === 'hello')).toBe(false);
  });

  it('shows the whole staff every thread, but nobody outside the course', async () => {
    expect((await thread(inst, ids.ben)).json().items.map((i: { body: string }) => i.body)).toContain('hello');
    expect((await thread(inst)).statusCode).toBe(400);
    expect((await thread(inst, ids.outsider)).statusCode).toBe(404);
    expect((await thread(outsider)).statusCode).toBe(404);
  });

  it('refuses empty and oversized messages', async () => {
    expect((await say(ada, '   ')).statusCode).toBe(400);
    expect((await say(ada, 'x'.repeat(5001))).statusCode).toBe(400);
  });

  it('marks a thread read for whoever reads it', async () => {
    await thread(grader, ids.ben);
    const read = await one(ctx.db, 'select 1 from thread_read r join thread t on t.id = r.thread_id where t.student_id = $1 and r.person_id = $2', [
      ids.ben,
      ids.grader,
    ]);
    expect(read).toBeDefined();
  });

  it('counts an unanswered message in the progress grid too', async () => {
    const r = (await inst.get(`/api/assignments/${ids.assignmentId}/progress`)).json();
    expect(r.students.find((s: { name: string }) => s.name === 'Ben').attention.map((a: { reason: string }) => a.reason)).toEqual(['unanswered']);
  });
});

describe('comment bank', () => {
  it('offers every note written on a problem in this assignment, most used first, for staff only', async () => {
    const add = async (student: Client, bodies: [number, string][]) => {
      const sub = await submit(student);
      const layer = (await one<{ id: string }>(ctx.db, 'insert into feedback_layer (submission_id) values ($1) returning id', [sub]))!.id;
      for (const [i, [p, body]] of bodies.entries()) {
        await ctx.db.query(
          `insert into note (layer_id, note_id, author_id, anchor_kind, problem_id, body, created_at) values ($1, $2, $3, 'problem', $4, $5, now())`,
          [layer, `n${i}`, ids.grader, problems[p], body],
        );
      }
    };
    await add(ada, [[0, 'Check $n = 0$.'], [1, 'Nice.']]);
    await add(ben, [[0, '  Check $n = 0$. '], [0, 'Where is $p$ prime used?'], [0, '   ']]);
    const bank = (await grader.get(`/api/assignments/${ids.assignmentId}/bank?problem=${problems[0]}`)).json();
    expect(bank.map((b: { body: string; uses: number }) => [b.body, b.uses])).toEqual([
      ['Check $n = 0$.', 2],
      ['Where is $p$ prime used?', 1],
    ]);
    expect((await ada.get(`/api/assignments/${ids.assignmentId}/bank?problem=${problems[0]}`)).statusCode).toBe(403);
  });
});
