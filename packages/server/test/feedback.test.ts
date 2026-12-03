import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { addNote, notesOf, readNotes, reviewsOf, strokesOf, type Stroke } from '@grade/shared';
import { many, one } from '../src/db.ts';
import { connectLayer, tick } from './layerClient.ts';
import { login, PDF, seed, setup, type Client, type Ctx } from './helpers.ts';

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let inst: Client, grader: Client, ada: Client, ben: Client;
let sub: string; // Ada's submission
let problems: string[];

const stroke = (author: string, over: Partial<Stroke> = {}): Stroke => ({
  page: 0,
  tool: 'pen',
  color: 'purple',
  width: 2,
  points: [10, 10, 0.5, 20, 20, 0.6],
  author,
  at: Date.now(),
  ...over,
});

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
  [inst, grader, ada, ben] = await Promise.all(['inst@x.test', 'grader@x.test', 'ada@x.test', 'ben@x.test'].map((e) => login(ctx, e)));
  for (const label of ['1', '2', '3']) {
    await ctx.db.query('insert into problem (assignment_id, position, label) values ($1, $2, $3)', [ids.assignmentId, Number(label), label]);
  }
  problems = (await many<{ id: string }>(ctx.db, 'select id from problem where assignment_id = $1 order by position', [ids.assignmentId])).map((r) => r.id);
  const slot = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'a.pdf' })).json();
  await ctx.storage.put(slot.key, PDF);
  sub = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions`, { key: slot.key, kind: 'pdf', name: 'a.pdf' })).json().id;
  // Stand in for the worker.
  await ctx.db.query(`update submission set processing_state = 'ready', pdf_key = source_key, page_count = 2 where id = $1`, [sub]);
});
afterAll(() => ctx.close());

/** The server's copy of the document. */
async function serverDoc<T>(fn: (doc: Y.Doc) => T): Promise<T> {
  const layer = await one<{ id: string }>(ctx.db, 'select id from feedback_layer where submission_id = $1', [sub]);
  return ctx.layers.read(layer!.id, fn);
}

describe('live layer', () => {
  it('accepts a grader’s own strokes and shares them with other staff', async () => {
    const g = await connectLayer(ctx, grader, sub);
    const i = await connectLayer(ctx, inst, sub);
    strokesOf(g.doc).set('s1', stroke(ids.grader));
    await tick();
    expect(strokesOf(i.doc).get('s1')?.author).toBe(ids.grader);
    expect(await serverDoc((d) => strokesOf(d).has('s1'))).toBe(true);
    // Writing claimed the layer for the grader.
    const layer = await one<{ claimed_by: string; last_edit_at: Date }>(ctx.db, 'select claimed_by, last_edit_at from feedback_layer where submission_id = $1', [sub]);
    expect(layer).toMatchObject({ claimed_by: ids.grader });
    expect(layer!.last_edit_at).not.toBeNull();
    g.close();
    i.close();
  });

  it('refuses forged authorship and invalid values, and drops the connection', async () => {
    const cases: [string, (d: Y.Doc) => void][] = [
      ['stroke in someone else’s name', (d) => strokesOf(d).set('forged', stroke(ids.instructor))],
      ['stroke on a page that doesn’t exist', (d) => strokesOf(d).set('p9', stroke(ids.grader, { page: 9 }))],
      ['note in someone else’s name', (d) => addNote(d, 'n-forged', { author: ids.ada, anchor: { kind: 'submission' } })],
      ['note on an unknown problem', (d) => addNote(d, 'n-bad', { author: ids.grader, anchor: { kind: 'problem', problemId: ids.courseId } })],
      ['review by someone else', (d) => reviewsOf(d).set(problems[0]!, { by: ids.instructor, at: 1 })],
      ['an unknown top-level type', (d) => d.getMap('grades').set('x', 1)],
    ];
    for (const [name, change] of cases) {
      const g = await connectLayer(ctx, grader, sub);
      change(g.doc);
      expect(await g.closed, name).toBe(4400);
    }
    expect(await serverDoc((d) => [strokesOf(d).has('forged'), notesOf(d).has('n-forged'), d.share.has('grades')])).toEqual([false, false, false]);
  });

  it('lets any staff member edit a note’s text, but not its author', async () => {
    const g = await connectLayer(ctx, grader, sub);
    addNote(g.doc, 'n1', { author: ids.grader, anchor: { kind: 'problem', problemId: problems[1]! }, body: 'Check $n = 0$.' });
    await tick();
    const i = await connectLayer(ctx, inst, sub);
    (notesOf(i.doc).get('n1')!.get('body') as Y.Text).insert(0, 'Nice. ');
    await tick();
    expect(await serverDoc((d) => readNotes(d)[0]!.body)).toBe('Nice. Check $n = 0$.');
    notesOf(i.doc).get('n1')!.set('author', ids.instructor);
    expect(await i.closed).toBe(4400);
    g.close();
  });

  it('keeps a stroke immutable once written', async () => {
    const g = await connectLayer(ctx, grader, sub);
    strokesOf(g.doc).set('s1', stroke(ids.grader, { color: 'black' }));
    expect(await g.closed).toBe(4400);
  });

  it('shuts out students before return, and other students always', async () => {
    const a = await connectLayer(ctx, ada, sub);
    expect(await a.closed).toBe(4403);
    const b = await connectLayer(ctx, ben, sub);
    expect(await b.closed).toBe(4403);
    expect((await ada.get(`/api/submissions/${sub}/feedback`)).statusCode).toBe(404);
  });

  it('requires a matching Origin on the upgrade', async () => {
    const g = await connectLayer(ctx, grader, sub, { origin: 'https://evil.test' });
    expect(g.closeCode).toBe(-1);
    expect(g.doc.getMap('strokes').size).toBe(0);
  });
});

describe('return', () => {
  it('marks remaining problems reviewed, projects, and emails once', async () => {
    const r = await grader.post(`/api/submissions/${sub}/return`);
    expect(r.statusCode).toBe(200);
    expect(r.json().emailed).toBe(true);
    const reviewed = await many(ctx.db, 'select problem_id from problem_review r join feedback_layer l on l.id = r.layer_id where l.submission_id = $1', [sub]);
    expect(reviewed).toHaveLength(3);
    expect(ctx.jobs.sent.filter((j) => j.name === 'send-email')).toHaveLength(1);
    expect((await grader.post(`/api/submissions/${sub}/return`)).json().emailed).toBe(false);
    expect(ctx.jobs.sent.filter((j) => j.name === 'send-email')).toHaveLength(1);
  });

  it('shows the student their feedback and squares', async () => {
    const f = (await ada.get(`/api/submissions/${sub}/feedback`)).json();
    expect(f.notes.map((n: { body: string }) => n.body)).toEqual(['Nice. Check $n = 0$.']);
    expect(f.notes[0].authorName).toBe('Grader');
    const page = (await ada.get(`/api/assignments/${ids.assignmentId}`)).json();
    const v = page.versions[0];
    expect(v.returnedAt).not.toBeNull();
    expect(v.squares).toEqual({ [problems[0]!]: 'reviewed', [problems[1]!]: 'feedback', [problems[2]!]: 'reviewed' });
    expect(v.layer).toBeUndefined(); // no stuck reasons or claims for students
    expect((await ben.get(`/api/submissions/${sub}/feedback`)).statusCode).toBe(404);
  });

  it('lets the student follow later edits live, read-only', async () => {
    const a = await connectLayer(ctx, ada, sub);
    expect(a.closeCode).toBe(null);
    expect(strokesOf(a.doc).has('s1')).toBe(true);
    const g = await connectLayer(ctx, grader, sub);
    strokesOf(g.doc).set('s2', stroke(ids.grader));
    await tick();
    expect(strokesOf(a.doc).has('s2')).toBe(true);
    // A student's write closes the connection and changes nothing.
    strokesOf(a.doc).set('s3', stroke(ids.ada));
    expect(await a.closed).toBe(4403);
    expect(await serverDoc((d) => strokesOf(d).has('s3'))).toBe(false);
    g.close();
  });

  it('return-all returns drafted layers only', async () => {
    const slot = (await ben.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'b.pdf' })).json();
    await ctx.storage.put(slot.key, PDF);
    const bsub = (await ben.post(`/api/assignments/${ids.assignmentId}/submissions`, { key: slot.key, kind: 'pdf', name: 'b.pdf' })).json().id;
    await ctx.db.query(`update submission set processing_state = 'ready', page_count = 1 where id = $1`, [bsub]);
    expect((await inst.post(`/api/assignments/${ids.assignmentId}/return-all`)).json().returned).toBe(0); // Ben's is untouched
    const g = await connectLayer(ctx, grader, bsub);
    strokesOf(g.doc).set('b1', stroke(ids.grader));
    await tick(150);
    g.close();
    expect((await inst.post(`/api/assignments/${ids.assignmentId}/return-all`)).json().returned).toBe(1);
  });
});

describe('persistence', () => {
  it('reloads a layer from its updates and snapshot', async () => {
    const before = await serverDoc((d) => Y.encodeStateAsUpdate(d));
    await ctx.layers.closeAll(); // projects, compacts and unloads
    const snap = await one(ctx.db, 'select 1 from ydoc_snapshot s join feedback_layer l on l.id = s.layer_id where l.submission_id = $1', [sub]);
    expect(snap).toBeDefined();
    const after = await serverDoc((d) => {
      const fresh = new Y.Doc();
      Y.applyUpdate(fresh, before);
      return [strokesOf(d).size, notesOf(d).size, reviewsOf(d).size, strokesOf(fresh).size];
    });
    expect(after[0]).toBe(after[3]);
    expect(after[1]).toBe(1);
    expect(after[2]).toBe(3);
  });

  it('shows staff the grading state per student', async () => {
    const r = (await grader.get(`/api/assignments/${ids.assignmentId}`)).json();
    const adaRow = r.students.find((s: { name: string }) => s.name === 'Ada');
    expect(adaRow.latest.layer).toMatchObject({ state: 'returned', claimedBy: 'Grader' });
    await grader.post(`/api/submissions/${sub}/stuck`, { reason: 'Is this proof circular?' });
    const again = (await inst.get(`/api/assignments/${ids.assignmentId}`)).json();
    expect(again.students.find((s: { name: string }) => s.name === 'Ada').latest.layer.stuck).toBe('Is this proof circular?');
    const g = (await inst.get(`/api/submissions/${sub}/grading`)).json();
    expect(g.layer.stuck.by).toBe('Grader');
    expect(g.queue.map((q: { name: string }) => q.name)).toEqual(['Ada', 'Ben']);
  });
});

describe('resubmission', () => {
  it('gets a fresh layer, while the returned feedback stays readable', async () => {
    const slot = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'v2.pdf' })).json();
    await ctx.storage.put(slot.key, PDF);
    const v2 = (await ada.post(`/api/assignments/${ids.assignmentId}/submissions`, { key: slot.key, kind: 'pdf', name: 'v2.pdf' })).json().id;
    await ctx.db.query(`update submission set processing_state = 'ready', page_count = 1 where id = $1`, [v2]);

    const page = (await ada.get(`/api/assignments/${ids.assignmentId}`)).json();
    expect(page.versions.map((v: { returnedAt: string | null }) => v.returnedAt !== null)).toEqual([false, true]);
    expect(page.versions[1].squares).not.toBeNull();
    expect((await ada.get(`/api/submissions/${sub}/feedback`)).json().notes).toHaveLength(1);

    const g = await connectLayer(ctx, grader, v2);
    expect(strokesOf(g.doc).size).toBe(0);
    expect(notesOf(g.doc).size).toBe(0);
    g.close();
    const layers = await many(ctx.db, 'select l.id from feedback_layer l join submission s on s.id = l.submission_id where s.student_id = $1', [ids.ada]);
    expect(layers).toHaveLength(2);
    // The new version isn't returned, so Ada can't open its layer yet.
    expect(await (await connectLayer(ctx, ada, v2)).closed).toBe(4403);
  });
});

describe('view as', () => {
  it('gives a superuser viewing as a grader a read-only connection', async () => {
    const su = await login(ctx, 'blaze@x.test');
    const own = await connectLayer(ctx, su, sub);
    expect(own.closeCode).toBe(null); // a superuser is staff, and may write as themselves
    own.close();
    await su.post('/api/auth/view-as', { personId: ids.grader });
    const viewing = await connectLayer(ctx, su, sub);
    expect(viewing.closeCode).toBe(null);
    expect(strokesOf(viewing.doc).has('s1')).toBe(true); // reads as the grader
    strokesOf(viewing.doc).set('as-grader', stroke(ids.grader));
    expect(await viewing.closed).toBe(4403);
    expect(await serverDoc((d) => strokesOf(d).has('as-grader'))).toBe(false);
  });

  it('closes open sockets when view-as starts, so they can’t keep writing as the superuser', async () => {
    const su = await login(ctx, 'blaze@x.test');
    const open = await connectLayer(ctx, su, sub);
    expect(open.closeCode).toBe(null);
    await su.post('/api/auth/view-as', { personId: ids.ada });
    expect(await open.closed).toBe(4403);
  });
});

describe('revoking access to open sockets', () => {
  it('signing out closes that session’s sockets', async () => {
    const c = await login(ctx, 'inst@x.test');
    const open = await connectLayer(ctx, c, sub);
    const other = await connectLayer(ctx, inst, sub); // another session of the same person stays
    await c.post('/api/auth/logout');
    expect(await open.closed).toBe(4403);
    expect(other.closeCode).toBe(null);
    other.close();
  });

  it('a role change closes the person’s sockets in that course', async () => {
    const g2 = await login(ctx, 'grader@x.test');
    const open = await connectLayer(ctx, g2, sub);
    await inst.post(`/api/courses/${ids.courseId}/roster`, { entries: [{ email: 'grader@x.test', role: 'student' }] });
    try {
      expect(await open.closed).toBe(4403);
      // Reconnecting as a student to someone else's submission is refused.
      expect(await (await connectLayer(ctx, g2, sub)).closed).toBe(4403);
    } finally {
      await inst.post(`/api/courses/${ids.courseId}/roster`, { entries: [{ email: 'grader@x.test', role: 'grader' }] });
    }
  });

  it('removal from the roster closes the person’s sockets, and they can’t reconnect', async () => {
    const g2 = await login(ctx, 'grader@x.test');
    const open = await connectLayer(ctx, g2, sub);
    const r = await inst.req('DELETE', `/api/courses/${ids.courseId}/roster/${ids.grader}`);
    expect(r.statusCode).toBe(200);
    expect(await open.closed).toBe(4403);
    // A write sent after removal never lands.
    strokesOf(open.doc).set('after-removal', stroke(ids.grader));
    await tick();
    expect(await serverDoc((d) => strokesOf(d).has('after-removal'))).toBe(false);
    expect((await connectLayer(ctx, g2, sub)).closeCode).toBe(-1); // upgrade refused: not in the course
  });
});
