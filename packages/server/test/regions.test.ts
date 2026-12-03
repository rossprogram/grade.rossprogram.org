import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { many } from '../src/db.ts';
import { login, PDF, seed, setup, type Client, type Ctx } from './helpers.ts';

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let grader: Client, ada: Client;
let sub: string;
let problems: string[];

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
  [grader, ada] = await Promise.all(['grader@x.test', 'ada@x.test'].map((e) => login(ctx, e)));
  for (const label of ['1', '2']) {
    await ctx.db.query('insert into problem (assignment_id, position, label) values ($1, $2, $3)', [ids.assignmentId, Number(label), label]);
  }
  problems = (await many<{ id: string }>(ctx.db, 'select id from problem where assignment_id = $1 order by position', [ids.assignmentId])).map((r) => r.id);
  const slot = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'a.pdf' })).json();
  await ctx.storage.put(slot.key, PDF);
  sub = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions`, { key: slot.key, kind: 'pdf', name: 'a.pdf' })).json().id;
  await ctx.db.query(`update submission set processing_state = 'ready', page_count = 2 where id = $1`, [sub]);
});
afterAll(() => ctx.close());

const put = (c: Client, problem: string, body: unknown) => c.req('PUT', `/api/submissions/${sub}/regions/${problem}`, body);

describe('regions', () => {
  it('lets staff set a start, and replace a model start with their own', async () => {
    await ctx.db.query(`insert into problem_region (submission_id, problem_id, page, y, source) values ($1, $2, 0, 100, 'model')`, [sub, problems[1]]);
    expect((await put(grader, problems[0]!, { page: 0, y: 72 })).statusCode).toBe(200);
    expect((await put(grader, problems[1]!, { page: 1, y: 40.5 })).statusCode).toBe(200);
    const r = (await grader.get(`/api/submissions/${sub}/regions`)).json();
    expect(r).toEqual(
      expect.arrayContaining([
        { problemId: problems[0], page: 0, y: 72, source: 'staff' },
        { problemId: problems[1], page: 1, y: 40.5, source: 'staff' },
      ]),
    );
  });

  it('refuses pages that don’t exist, problems from elsewhere, and students', async () => {
    expect((await put(grader, problems[0]!, { page: 2, y: 0 })).statusCode).toBe(400);
    expect((await put(grader, problems[0]!, { page: 0, y: -1 })).statusCode).toBe(400);
    expect((await put(grader, ids.courseId, { page: 0, y: 0 })).statusCode).toBe(404);
    expect((await put(ada, problems[0]!, { page: 0, y: 0 })).statusCode).toBe(403);
    expect((await ada.get(`/api/submissions/${sub}/regions`)).statusCode).toBe(403);
  });

  it('can be cleared', async () => {
    expect((await grader.req('DELETE', `/api/submissions/${sub}/regions/${problems[0]}`)).statusCode).toBe(200);
    expect((await grader.get(`/api/submissions/${sub}/regions`)).json()).toHaveLength(1);
  });
});
