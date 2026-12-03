import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one } from '@grade/server/db.ts';
import { login, seed, setup, type Ctx } from '../../server/test/helpers.ts';
import { makeSamplePdf } from '../../client/src/samplePdf.ts';
import { compileProblemSet } from '../src/compileProblemSet.ts';
import { countPages, processSubmission } from '../src/processSubmission.ts';
import type { CompileResult, TexCompiler } from '../src/texCompiler.ts';

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let n = 0;

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
});
afterAll(() => ctx.close());

async function texSubmission() {
  const key = `courses/c/assignments/a/students/s/${++n}/source.tex`;
  await ctx.storage.put(key, new TextEncoder().encode('\\documentclass{article}\\begin{document}Hi\\end{document}'));
  return (await one<{ id: string }>(
    ctx.db,
    `insert into submission (assignment_id, student_id, version, source_kind, source_key, byte_size) values ($1, $2, $3, 'tex', $4, 50) returning id`,
    [ids.assignmentId, ids.ada, n, key],
  ))!.id;
}
const fake = (result: CompileResult | Error): TexCompiler & { sent: number } => ({
  sent: 0,
  async compile() {
    this.sent++;
    if (result instanceof Error) throw result;
    return result;
  },
});
const state = (id: string) =>
  one<{ processing_state: string; page_count: number | null; pdf_key: string | null; processing_error: string | null }>(
    ctx.db,
    'select processing_state, page_count, pdf_key, processing_error from submission where id = $1',
    [id],
  );

describe('TeX submissions', () => {
  it('stay pending when no compiler is configured', async () => {
    const id = await texSubmission();
    expect(await processSubmission({ db: ctx.db, storage: ctx.storage, tex: null }, id)).toBe('skipped');
    expect((await state(id))!.processing_state).toBe('pending');
  });

  it('become ready with the compiled PDF, a page count and a recorded run', async () => {
    const id = await texSubmission();
    const tex = fake({ ok: true, pdf: makeSamplePdf(2), log: 'Output written on main.pdf (2 pages).', engine: 'pdflatex', durationMs: 1234 });
    expect(await processSubmission({ db: ctx.db, storage: ctx.storage, tex }, id)).toBe('ready');
    const s = await state(id);
    expect(s).toMatchObject({ processing_state: 'ready', page_count: 2 });
    expect(s!.pdf_key).toMatch(/compiled\.pdf$/);
    // The stored PDF must be the real one, readable, not an emptied buffer.
    expect(await countPages(await ctx.storage.getBytes(s!.pdf_key!))).toBe(2);
    const run = await one(ctx.db, 'select state, engine, duration_ms from compile_run where submission_id = $1', [id]);
    expect(run).toEqual({ state: 'ok', engine: 'pdflatex', duration_ms: 1234 });
  });

  it('fail with the log kept for the student when TeX does not compile', async () => {
    const id = await texSubmission();
    const tex = fake({ ok: false, log: '! Undefined control sequence.\nl.3 \\foo', engine: 'pdflatex' });
    expect(await processSubmission({ db: ctx.db, storage: ctx.storage, tex }, id)).toBe('failed');
    expect((await state(id))!.processing_error).toMatch(/did not compile/);
    const ada = await login(ctx, 'ada@x.test');
    const log = await ada.get(`/api/submissions/${id}/compile-log`);
    expect(log.statusCode).toBe(200);
    expect(log.body).toContain('Undefined control sequence');
    const ben = await login(ctx, 'ben@x.test');
    expect((await ben.get(`/api/submissions/${id}/compile-log`)).statusCode).toBe(404);
    // It shows in needs attention as a failed compile.
    const inst = await login(ctx, 'inst@x.test');
    const items = (await inst.get(`/api/courses/${ids.courseId}/attention`)).json();
    expect(items.some((x: { detail: string }) => x.detail.startsWith('TeX did not compile'))).toBe(true);
  });

  it('stay pending and throw when the compiler is unreachable, so the job retries', async () => {
    const id = await texSubmission();
    await expect(processSubmission({ db: ctx.db, storage: ctx.storage, tex: fake(new Error('Lambda throttled')) }, id)).rejects.toThrow('throttled');
    expect((await state(id))!.processing_state).toBe('pending');
  });
});

describe('TeX problem sets', () => {
  async function texProblemSet() {
    const key = `courses/c/assignments/${ids.assignmentId}/problem-set/ps-${++n}.tex`;
    await ctx.storage.put(key, new TextEncoder().encode('\\documentclass{article}\\begin{document}1. Prove it.\\end{document}'));
    await ctx.db.query(`update assignment set problem_set_source_key = $2, problem_set_state = 'compiling', problem_set_key = null where id = $1`, [ids.assignmentId, key]);
    return key;
  }
  const ps = () =>
    one<{ problem_set_key: string | null; problem_set_state: string; problem_set_log_key: string | null }>(
      ctx.db,
      'select problem_set_key, problem_set_state, problem_set_log_key from assignment where id = $1',
      [ids.assignmentId],
    );
  const deps = (tex: TexCompiler | null) => ({ db: ctx.db, storage: ctx.storage, tex });

  it('publishes the compiled PDF and keeps the log', async () => {
    const key = await texProblemSet();
    const r = await compileProblemSet(deps(fake({ ok: true, pdf: makeSamplePdf(1), log: 'ok', engine: 'pdflatex' })), ids.assignmentId, key);
    expect(r).toBe('ready');
    const s = (await ps())!;
    expect(s.problem_set_state).toBe('ready');
    expect(s.problem_set_key).toBe(key.replace(/\.tex$/, '.pdf'));
    expect(await countPages(await ctx.storage.getBytes(s.problem_set_key!))).toBe(1);
    expect(new TextDecoder().decode(await ctx.storage.getBytes(s.problem_set_log_key!))).toBe('ok');
  });

  it('marks a failed compile, with no PDF for students', async () => {
    const key = await texProblemSet();
    expect(await compileProblemSet(deps(fake({ ok: false, log: '! Missing $ inserted.', engine: 'pdflatex' })), ids.assignmentId, key)).toBe('failed');
    expect(await ps()).toMatchObject({ problem_set_state: 'failed', problem_set_key: null });
    const inst = await login(ctx, 'inst@x.test');
    const log = await inst.get(`/api/assignments/${ids.assignmentId}/problem-set/log`);
    expect(log.body).toContain('Missing $ inserted');
    expect((await inst.get(`/api/assignments/${ids.assignmentId}/problem-set`)).statusCode).toBe(404);
  });

  it('drops the result when a newer upload has replaced the source', async () => {
    const old = await texProblemSet();
    const newer = await texProblemSet();
    expect(await compileProblemSet(deps(fake({ ok: true, pdf: makeSamplePdf(1), log: '', engine: 'pdflatex' })), ids.assignmentId, old)).toBe('skipped');
    expect(await ps()).toMatchObject({ problem_set_state: 'compiling', problem_set_key: null });
    expect(newer).not.toBe(old);
  });

  it('waits when no compiler is configured', async () => {
    const key = await texProblemSet();
    expect(await compileProblemSet(deps(null), ids.assignmentId, key)).toBe('skipped');
    expect((await ps())!.problem_set_state).toBe('compiling');
  });
});

describe('the local compiler', () => {
  it('sends one compile at a time (the emulator can’t take two)', async () => {
    const { LocalTexCompiler } = await import('../src/texCompiler.ts');
    let inFlight = 0;
    let most = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 30));
      inFlight--;
      return new Response(JSON.stringify({ ok: false, log: 'x', engine: 'pdflatex' }));
    }) as typeof fetch;
    try {
      const c = new LocalTexCompiler('http://compiler.test');
      await Promise.all([1, 2, 3].map(() => c.compile(new Uint8Array([1]))));
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(most).toBe(1);
  });
});
