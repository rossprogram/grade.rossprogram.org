import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { strokesOf, type Stroke } from '@grade/shared';
import { many } from '../src/db.ts';
import { connectLayer, tick } from './layerClient.ts';
import { login, PDF, seed, setup, type Client, type Ctx } from './helpers.ts';

// Ink alone is feedback: a problem whose region holds a stroke shows the
// student 'feedback', not 'reviewed, no comments'.

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let grader: Client, ada: Client;
let sub: string;
let problems: string[];

const stroke = (page: number, y: number): Stroke => ({
  page, tool: 'pen', color: 'purple', width: 2, points: [50, y - 4, 0.5, 90, y + 4, 0.5], author: ids.grader, at: Date.now(),
});

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
  [grader, ada] = await Promise.all(['grader@x.test', 'ada@x.test'].map((e) => login(ctx, e)));
  for (const n of [1, 2, 3]) await ctx.db.query('insert into problem (assignment_id, position, label) values ($1, $2, $3)', [ids.assignmentId, n, String(n)]);
  problems = (await many<{ id: string }>(ctx.db, 'select id from problem where assignment_id = $1 order by position', [ids.assignmentId])).map((r) => r.id);
  const slot = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'a.pdf' })).json();
  await ctx.storage.put(slot.key, PDF);
  sub = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions`, { key: slot.key, kind: 'pdf', name: 'a.pdf' })).json().id;
  await ctx.db.query(`update submission set processing_state = 'ready', pdf_key = source_key, page_count = 2 where id = $1`, [sub]);
  // Problem 1 starts at the top of page 0, problem 2 halfway down it, problem 3 on page 1.
  for (const [i, [page, y]] of [[0, 0], [0, 400], [1, 100]].entries()) {
    await ctx.db.query(`insert into problem_region (submission_id, problem_id, page, y, source) values ($1, $2, $3, $4, 'staff')`, [sub, problems[i], page, y]);
  }
});
afterAll(() => ctx.close());

describe('ink as feedback', () => {
  it('a problem with only ink in its region shows as having feedback', async () => {
    const g = await connectLayer(ctx, grader, sub);
    strokesOf(g.doc).set('s-p2', stroke(0, 600)); // in problem 2
    strokesOf(g.doc).set('s-p2-overflow', stroke(1, 40)); // page 1 above problem 3's start: still problem 2
    await tick();
    g.close();
    expect((await grader.post(`/api/submissions/${sub}/return`)).statusCode).toBe(200);
    const v = (await ada.get(`/api/assignments/${ids.assignmentId}`)).json().versions[0];
    expect(v.squares).toEqual({ [problems[0]!]: 'reviewed', [problems[1]!]: 'feedback', [problems[2]!]: 'reviewed' });
    // The feedback list knows where: problem 2, starting on page 0.
    expect((await ada.get(`/api/submissions/${sub}/feedback`)).json().inked).toEqual([{ problemId: problems[1], page: 0 }]);
  });

  it('moving a problem’s start moves the ink with it', async () => {
    // Problem 3 now starts at the top of page 1, so the overflow stroke is its.
    await ctx.db.query('update problem_region set y = 0 where submission_id = $1 and problem_id = $2', [sub, problems[2]]);
    const v = (await ada.get(`/api/assignments/${ids.assignmentId}`)).json().versions[0];
    expect(v.squares[problems[2]!]).toBe('feedback');
  });

  it('erased ink stops counting', async () => {
    const g = await connectLayer(ctx, grader, sub);
    strokesOf(g.doc).delete('s-p2');
    strokesOf(g.doc).delete('s-p2-overflow');
    await tick();
    g.close();
    await ctx.layers.closeAll(); // persist and project
    const v = (await ada.get(`/api/assignments/${ids.assignmentId}`)).json().versions[0];
    expect(Object.values(v.squares)).toEqual(['reviewed', 'reviewed', 'reviewed']);
  });
});
