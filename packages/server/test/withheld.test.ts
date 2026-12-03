import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addNote, reviewsOf, strokesOf, type Stroke } from '@grade/shared';
import { one } from '../src/db.ts';
import { connectLayer, tick } from './layerClient.ts';
import { login, PDF, seed, setup, type Client, type Ctx } from './helpers.ts';

// Feedback is a draft until staff return it. Before then the student must not
// be able to see any of it, by any route, the live connection, or email; after
// it, they see it all. Every GET route is swept, so a new one is covered too.

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let grader: Client, ada: Client;
let problem: string;
const routes: { method: string; url: string; websocket: boolean }[] = [];

/** Email to Ada, sent directly or queued. */
const emailsToAda = () => [
  ...ctx.mailer.sent.filter((m) => m.to === 'ada@x.test'),
  ...ctx.jobs.sent.filter((j) => j.name === 'send-email' && (j.data as { to: string }).to === 'ada@x.test'),
];

const stroke = (author: string): Stroke => ({ page: 0, tool: 'pen', color: 'purple', width: 2, points: [10, 10, 0.5, 20, 20, 0.6], author, at: Date.now() });

async function submit(name: string) {
  const slot = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name })).json();
  await ctx.storage.put(slot.key, PDF);
  const id = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions`, { key: slot.key, kind: 'pdf', name })).json().id as string;
  await ctx.db.query(`update submission set processing_state = 'ready', pdf_key = source_key, page_count = 2 where id = $1`, [id]);
  return id;
}

/** A grader drafts feedback carrying a marker: a stroke, a note on the whole work, a note on a problem, a review. */
async function draft(sub: string, marker: string) {
  const g = await connectLayer(ctx, grader, sub);
  strokesOf(g.doc).set(`stroke-${marker}`, stroke(ids.grader));
  addNote(g.doc, `n1-${marker}`, { author: ids.grader, anchor: { kind: 'submission' }, body: `overall ${marker}` });
  addNote(g.doc, `n2-${marker}`, { author: ids.grader, anchor: { kind: 'problem', problemId: problem }, body: `problem ${marker}` });
  reviewsOf(g.doc).set(problem, { by: ids.grader, at: Date.now() });
  await tick();
  g.close();
  await ctx.layers.closeAll(); // persist and project, as on unload
}

/** Every GET route, as this client, for this submission: which responses mention the marker. */
async function sweep(c: Client, sub: string, marker: string) {
  const params: Record<string, string> = {
    courseId: ids.courseId,
    assignmentId: ids.assignmentId,
    submissionId: sub,
    problemId: problem,
    personId: ids.ada,
    tokenId: '00000000-0000-0000-0000-000000000000',
  };
  const seen: string[] = [];
  for (const r of routes) {
    if (r.method !== 'GET' || r.websocket || !r.url.startsWith('/api/')) continue;
    const url = r.url.replace(/:(\w+)/g, (_, p: string) => params[p]!) + (r.url.endsWith('/bank') ? `?problem=${problem}` : '');
    const res = await c.get(url);
    if (res.body.includes(marker)) seen.push(`${r.url} (${res.statusCode})`);
  }
  return seen;
}

async function liveLayer(c: Client, sub: string) {
  const p = await connectLayer(ctx, c, sub);
  const out = { closedWith: p.closeCode, strokes: [...strokesOf(p.doc).keys()] };
  p.close();
  return out;
}

beforeAll(async () => {
  ctx = await setup({ onRoute: (r) => routes.push(r) });
  ids = await seed(ctx.db);
  await ctx.db.query(`insert into problem (assignment_id, position, label) values ($1, 1, '1')`, [ids.assignmentId]);
  problem = (await one<{ id: string }>(ctx.db, 'select id from problem where assignment_id = $1', [ids.assignmentId]))!.id;
  [grader, ada] = await Promise.all(['grader@x.test', 'ada@x.test'].map((e) => login(ctx, e)));
});
afterAll(() => ctx.close());

describe('feedback before it is returned', () => {
  let v1: string;

  it('reaches the student by no route, no live connection and no email', async () => {
    v1 = await submit('v1.pdf');
    ctx.mailer.sent = [];
    ctx.jobs.sent = [];
    await draft(v1, 'DRAFT1x9');
    expect(await sweep(ada, v1, 'DRAFT1x9')).toEqual([]);
    expect((await liveLayer(ada, v1)).strokes).toEqual([]);
    expect(emailsToAda()).toEqual([]);
    // Nor does the student learn it has been started.
    expect(await sweep(ada, v1, 'drafted')).toEqual([]);
    // Staff do see it (so the sweep can find the marker).
    expect((await sweep(grader, v1, 'DRAFT1x9')).length).toBeGreaterThan(0);
  });

  it('reaches the student once returned, with an email that says so', async () => {
    expect((await grader.post(`/api/submissions/${v1}/return`)).statusCode).toBe(200);
    const seen = await sweep(ada, v1, 'DRAFT1x9');
    expect(seen).toContain('/api/submissions/:submissionId/feedback (200)');
    expect((await liveLayer(ada, v1)).strokes).toEqual(['stroke-DRAFT1x9']);
    expect(emailsToAda()).toHaveLength(1);
  });

  it('a draft on a newer version stays hidden while the returned one stays visible', async () => {
    const v2 = await submit('v2.pdf');
    await draft(v2, 'DRAFT2k4');
    expect(await sweep(ada, v2, 'DRAFT2k4')).toEqual([]);
    expect(await sweep(ada, v1, 'DRAFT2k4')).toEqual([]);
    expect((await liveLayer(ada, v2)).strokes).toEqual([]);
    expect((await liveLayer(ada, v1)).strokes).toEqual(['stroke-DRAFT1x9']);
  });

  it('“return all drafted” returns only drafts, never untouched work, and the sweep then finds it', async () => {
    const r = (await grader.post(`/api/assignments/${ids.assignmentId}/return-all`)).json();
    expect(r).toEqual({ returned: 1 });
    const v2 = (await one<{ id: string }>(ctx.db, 'select id from submission where student_id = $1 and version = 2', [ids.ada]))!.id;
    expect(await sweep(ada, v2, 'DRAFT2k4')).toContain('/api/submissions/:submissionId/feedback (200)');
  });
});
