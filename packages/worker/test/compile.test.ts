import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one } from '@grade/server/db.ts';
import { login, seed, setup, type Ctx } from '../../server/test/helpers.ts';
import { makeSamplePdf } from '../../client/src/samplePdf.ts';
import { processSubmission } from '../src/processSubmission.ts';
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
    expect(await ctx.storage.head(s!.pdf_key!)).not.toBeNull();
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
