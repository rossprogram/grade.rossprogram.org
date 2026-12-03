import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, PDF, seed, setup, type Client, type Ctx } from './helpers.ts';

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let inst: Client, grader: Client, ada: Client, ben: Client, outsider: Client;

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
  [inst, grader, ada, ben, outsider] = await Promise.all(
    ['inst@x.test', 'grader@x.test', 'ada@x.test', 'ben@x.test', 'out@x.test'].map((e) => login(ctx, e)),
  );
});
afterAll(() => ctx.close());

/** Upload slot, "upload" to memory storage, confirm. */
async function submit(c: Client, bytes: Uint8Array = PDF, kind: 'pdf' | 'tex' = 'pdf') {
  const slot = await c.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind, size: bytes.length, name: `set.${kind}` });
  expect(slot.statusCode).toBe(200);
  const { key } = slot.json();
  await ctx.storage.put(key, bytes);
  return c.post(`/api/assignments/${ids.assignmentId}/submissions`, { key, kind, name: `set.${kind}` });
}

describe('courses and roster', () => {
  it('hides a course from people outside it', async () => {
    expect((await outsider.get(`/api/courses/${ids.courseId}`)).statusCode).toBe(404);
    expect((await outsider.get(`/api/assignments/${ids.assignmentId}`)).statusCode).toBe(404);
  });

  it('shows the roster to staff only, and lets only instructors change it', async () => {
    expect((await grader.get(`/api/courses/${ids.courseId}/roster`)).statusCode).toBe(200);
    expect((await ada.get(`/api/courses/${ids.courseId}/roster`)).statusCode).toBe(403);
    const add = { entries: [{ email: 'New@X.test', name: 'Newcomer', role: 'student' }] };
    expect((await grader.post(`/api/courses/${ids.courseId}/roster`, add)).statusCode).toBe(403);
    const r = await inst.post(`/api/courses/${ids.courseId}/roster`, add);
    expect(r.statusCode).toBe(200);
    expect(r.json().find((p: { email: string }) => p.email === 'new@x.test')).toMatchObject({ name: 'Newcomer', role: 'student' });
    // The new person can now request a code.
    await ada.post('/api/auth/request', { email: 'new@x.test' });
    expect(ctx.mailer.lastCodeFor('new@x.test')).toBeDefined();
  });

  it('only superusers create courses', async () => {
    expect((await inst.post('/api/courses', { title: 'X' })).statusCode).toBe(403);
    const su = await login(ctx, 'blaze@x.test');
    expect((await su.post('/api/courses', { title: 'Geometry' })).statusCode).toBe(200);
  });
});

describe('assignments', () => {
  it('lets instructors create one with problems; not graders or students', async () => {
    const body = { title: 'Set 2', dueAt: new Date(Date.now() + 7 * 86400_000).toISOString(), problems: ['1', '2', '3a', '3b'] };
    expect((await ada.post(`/api/courses/${ids.courseId}/assignments`, body)).statusCode).toBe(403);
    expect((await grader.post(`/api/courses/${ids.courseId}/assignments`, body)).statusCode).toBe(403);
    const r = await inst.post(`/api/courses/${ids.courseId}/assignments`, body);
    expect(r.statusCode).toBe(200);
    const got = (await ada.get(`/api/assignments/${r.json().id}`)).json();
    expect(got.problems.map((p: { label: string }) => p.label)).toEqual(['1', '2', '3a', '3b']);
    expect((await inst.post(`/api/courses/${ids.courseId}/assignments`, { ...body, problems: ['1', '1'] })).statusCode).toBe(400);
  });

  it('keeps problem ids stable when labels are edited', async () => {
    const created = await inst.post(`/api/courses/${ids.courseId}/assignments`, {
      title: 'Set 3',
      dueAt: new Date().toISOString(),
      problems: ['1', '2', '3'],
    });
    const id = created.json().id;
    const before = (await inst.get(`/api/assignments/${id}`)).json().problems;
    await inst.req('PATCH', `/api/assignments/${id}`, { problems: ['1', '2b'] });
    const after = (await inst.get(`/api/assignments/${id}`)).json().problems;
    expect(after.map((p: { label: string }) => p.label)).toEqual(['1', '2b']);
    expect(after[1].id).toBe(before[1].id);
  });
});

describe('problem sets as TeX', () => {
  it('uploads TeX for compiling, hidden from students until it compiles; a PDF replaces it', async () => {
    const tex = new TextEncoder().encode('\\documentclass{article}\\begin{document}1. Prove it.\\end{document}');
    const slot = (await inst.post(`/api/assignments/${ids.assignmentId}/problem-set/upload`, { size: tex.length, kind: 'tex' })).json();
    expect(slot.key).toMatch(/\.tex$/);
    expect(slot.headers['content-type']).toBe('text/x-tex');
    await ctx.storage.put(slot.key, tex);
    expect((await inst.post(`/api/assignments/${ids.assignmentId}/problem-set`, { key: slot.key, kind: 'pdf' })).statusCode).toBe(400); // kind must match
    const r = await inst.post(`/api/assignments/${ids.assignmentId}/problem-set`, { key: slot.key, kind: 'tex' });
    expect(r.json()).toEqual({ ok: true, state: 'compiling' });
    expect(ctx.jobs.sent.at(-1)).toMatchObject({ name: 'compile-problem-set', data: { assignmentId: ids.assignmentId, sourceKey: slot.key } });
    const a = (await inst.get(`/api/assignments/${ids.assignmentId}`)).json().assignment;
    expect(a).toMatchObject({ hasProblemSet: false, problemSetState: 'compiling', hasProblemSetSource: true });
    expect((await ada.get(`/api/assignments/${ids.assignmentId}/problem-set`)).statusCode).toBe(404);
    expect((await grader.get(`/api/assignments/${ids.assignmentId}/problem-set/source`)).statusCode).toBe(302);
    expect((await ada.get(`/api/assignments/${ids.assignmentId}/problem-set/source`)).statusCode).toBe(403);
    expect((await grader.req('POST', `/api/assignments/${ids.assignmentId}/problem-set/upload`, { size: 10, kind: 'tex' })).statusCode).toBe(403);

    const pdfSlot = (await inst.post(`/api/assignments/${ids.assignmentId}/problem-set/upload`, { size: PDF.length })).json();
    await ctx.storage.put(pdfSlot.key, PDF);
    expect((await inst.post(`/api/assignments/${ids.assignmentId}/problem-set`, { key: pdfSlot.key })).json().state).toBe('ready');
    const b = (await ada.get(`/api/assignments/${ids.assignmentId}`)).json().assignment;
    expect(b).toMatchObject({ hasProblemSet: true, problemSetState: 'ready', hasProblemSetSource: false });
  });
});

describe('submissions', () => {
  it('accepts a PDF, numbers versions, and queues processing', async () => {
    const r1 = await submit(ada);
    expect(r1.statusCode).toBe(200);
    expect(ctx.jobs.sent.at(-1)).toMatchObject({ name: 'process-submission', key: r1.json().id });
    const r2 = await submit(ada);
    const mine = (await ada.get(`/api/assignments/${ids.assignmentId}`)).json();
    expect(mine.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect(mine.versions[0].id).toBe(r2.json().id);
    expect(mine.versions[0].late).toBe(false);
  });

  it('numbers simultaneous confirms without a duplicate version', async () => {
    const slots = await Promise.all(
      [1, 2, 3].map(async () => {
        const slot = (await ben.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'p.pdf' })).json();
        await ctx.storage.put(slot.key, PDF);
        return slot.key as string;
      }),
    );
    const before = (await ben.get(`/api/assignments/${ids.assignmentId}`)).json().versions.length;
    const results = await Promise.all(slots.map((key) => ben.post(`/api/assignments/${ids.assignmentId}/submissions`, { key, kind: 'pdf', name: 'p.pdf' })));
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    const versions = (await ben.get(`/api/assignments/${ids.assignmentId}`)).json().versions.map((v: { version: number }) => v.version);
    expect(versions.slice(0, 3).sort()).toEqual([before + 1, before + 2, before + 3]);
  });

  it('marks work submitted after the due date late, and still accepts it', async () => {
    // Due just after Ada's latest submission: earlier versions on time, the next one late.
    await ctx.db.query(
      `update assignment set due_at = (select max(submitted_at) from submission where student_id = $2) + interval '1 millisecond' where id = $1`,
      [ids.assignmentId, ids.ada],
    );
    await new Promise((r) => setTimeout(r, 5));
    try {
      const r = await submit(ada);
      expect(r.statusCode).toBe(200);
      const mine = (await ada.get(`/api/assignments/${ids.assignmentId}`)).json();
      expect(mine.versions[0].late).toBe(true);
      expect(mine.versions.at(-1).late).toBe(false); // earlier versions keep their own badge
    } finally {
      await ctx.db.query(`update assignment set due_at = now() + interval '1 day' where id = $1`, [ids.assignmentId]);
    }
  });

  it('is idempotent on confirm', async () => {
    const slot = (await ben.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'x.pdf' })).json();
    await ctx.storage.put(slot.key, PDF);
    const body = { key: slot.key, kind: 'pdf', name: 'x.pdf' };
    const a = await ben.post(`/api/assignments/${ids.assignmentId}/submissions`, body);
    const b = await ben.post(`/api/assignments/${ids.assignmentId}/submissions`, body);
    expect(a.json().id).toBe(b.json().id);
  });

  it('rejects files that are not what they claim, oversized files, and other students’ keys', async () => {
    expect((await submit(ada, new TextEncoder().encode('hello'))).statusCode).toBe(400);
    expect((await submit(ada, new Uint8Array([0x5c, 0, 1]), 'tex')).statusCode).toBe(400);
    const big = await ada.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: 5 * 1024 * 1024, name: 'b.pdf' });
    expect(big.statusCode).toBe(400);
    const slot = (await ben.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: PDF.length, name: 'b.pdf' })).json();
    await ctx.storage.put(slot.key, PDF);
    const stolen = await ada.post(`/api/assignments/${ids.assignmentId}/submissions`, { key: slot.key, kind: 'pdf', name: 'b.pdf' });
    expect(stolen.statusCode).toBe(400);
  });

  it('accepts TeX source', async () => {
    const r = await submit(ben, new TextEncoder().encode('\\documentclass{article}\\begin{document}x\\end{document}'), 'tex');
    expect(r.statusCode).toBe(200);
  });

  it('staff can’t submit', async () => {
    const r = await grader.post(`/api/assignments/${ids.assignmentId}/submissions/upload`, { kind: 'pdf', size: 10, name: 'x.pdf' });
    expect(r.statusCode).toBe(403);
  });

  it('shows a submission to its owner and staff, and to no other student', async () => {
    const id = (await submit(ada)).json().id;
    expect((await ada.get(`/api/submissions/${id}`)).statusCode).toBe(200);
    expect((await grader.get(`/api/submissions/${id}`)).statusCode).toBe(200);
    expect((await ben.get(`/api/submissions/${id}`)).statusCode).toBe(404);
    expect((await outsider.get(`/api/submissions/${id}`)).statusCode).toBe(404);
    // Downloads follow the same rule and redirect to a presigned URL.
    const dl = await grader.get(`/api/submissions/${id}/file?which=source`);
    expect(dl.statusCode).toBe(302);
    expect(dl.headers.location).toMatch(/^memory:\/\/get\/courses\//);
    expect((await ben.get(`/api/submissions/${id}/file`)).statusCode).toBe(404);
  });

  it('gives staff every student with their latest submission', async () => {
    const r = (await grader.get(`/api/assignments/${ids.assignmentId}`)).json();
    const names = r.students.map((s: { name: string }) => s.name);
    expect(names).toEqual(['Ada', 'Ben', 'Newcomer']);
    expect(r.students[0].latest.version).toBeGreaterThan(1);
    expect(r.students[2].latest).toBeNull();
    expect((await ada.get(`/api/assignments/${ids.assignmentId}`)).json().students).toBeUndefined();
  });

  it('exports the latest submissions as a zip, for staff only', async () => {
    expect((await ada.get(`/api/assignments/${ids.assignmentId}/export.zip`)).statusCode).toBe(403);
    const r = await grader.get(`/api/assignments/${ids.assignmentId}/export.zip`);
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('application/zip');
    const body = r.rawPayload;
    expect(body.subarray(0, 2).toString()).toBe('PK');
    const names = body.toString('latin1');
    expect(names).toContain('Set 1/manifest.json');
    expect(names).toContain('Set 1/Ada/submission.pdf');
    expect(names).toContain('Set 1/Ben/submission.tex');
  });
});
