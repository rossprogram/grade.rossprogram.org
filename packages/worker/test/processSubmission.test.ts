import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one } from '@grade/server/db.ts';
import { seed, setup, type Ctx } from '../../server/test/helpers.ts';
import { makeSamplePdf } from '../../client/src/samplePdf.ts';
import { countPages, processSubmission } from '../src/processSubmission.ts';

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seed>>;
let n = 0;

beforeAll(async () => {
  ctx = await setup();
  ids = await seed(ctx.db);
});
afterAll(() => ctx.close());

/** A submission row whose file is already in storage, as after confirm. */
async function submission(bytes: Uint8Array, kind: 'pdf' | 'tex' = 'pdf') {
  const key = `test/${++n}/source.${kind}`;
  await ctx.storage.put(key, bytes);
  const row = await one<{ id: string }>(
    ctx.db,
    `insert into submission (assignment_id, student_id, version, source_kind, source_key, byte_size)
     values ($1, $2, $3, $4, $5, $6) returning id`,
    [ids.assignmentId, ids.ada, n, kind, key, bytes.length],
  );
  return row!.id;
}

const state = (id: string) =>
  one<{ processing_state: string; page_count: number | null; pdf_key: string | null; source_key: string; processing_error: string | null }>(
    ctx.db,
    'select processing_state, page_count, pdf_key, source_key, processing_error from submission where id = $1',
    [id],
  );

describe('process-submission', () => {
  it('records the page count of a readable PDF and marks it ready', async () => {
    const id = await submission(makeSamplePdf(4));
    await processSubmission(ctx, id);
    const s = await state(id);
    expect(s).toMatchObject({ processing_state: 'ready', page_count: 4, processing_error: null });
    expect(s!.pdf_key).toBe(s!.source_key);
  });

  it('marks an unreadable PDF failed with a reason, without throwing (no retry)', async () => {
    const id = await submission(new TextEncoder().encode('%PDF-1.4\nthis is not really a pdf'));
    await expect(processSubmission(ctx, id)).resolves.toBe('failed');
    const s = await state(id);
    expect(s!.processing_state).toBe('failed');
    expect(s!.processing_error).toMatch(/could not be read/);
    expect(s!.page_count).toBeNull();
  });

  it('leaves TeX sources pending for the compile step', async () => {
    const id = await submission(new TextEncoder().encode('\\documentclass{article}'), 'tex');
    await processSubmission(ctx, id);
    expect((await state(id))!.processing_state).toBe('pending');
  });

  it('is a no-op when run again (pg-boss retries are safe)', async () => {
    const id = await submission(makeSamplePdf(2));
    await processSubmission(ctx, id);
    await ctx.db.query(`update submission set page_count = 99 where id = $1`, [id]);
    await processSubmission(ctx, id);
    expect((await state(id))!.page_count).toBe(99);
  });

  it('ignores a submission that no longer exists', async () => {
    await expect(processSubmission(ctx, '00000000-0000-0000-0000-000000000000')).resolves.toBe('skipped');
  });

  it('throws when storage fails, so the job is retried', async () => {
    const id = await submission(makeSamplePdf(1));
    const broken = { ...ctx, storage: { ...ctx.storage, getBytes: async () => Promise.reject(new Error('S3 down')) } };
    await expect(processSubmission(broken as never, id)).rejects.toThrow('S3 down');
    expect((await state(id))!.processing_state).toBe('pending');
  });
});

describe('countPages', () => {
  it('rejects bytes that are not a PDF', async () => {
    await expect(countPages(new Uint8Array([1, 2, 3]))).rejects.toThrow();
  });
});

describe('countPages with Node Buffers', () => {
  it('leaves the caller’s bytes intact, so they can still be uploaded', async () => {
    // Compilers hand back Buffers; Buffer#slice is a view, so a "copy" made that way would be emptied.
    const big = Buffer.from(makeSamplePdf(3));
    const small = Buffer.from(makeSamplePdf(1)); // small Buffers share a pool with other data
    expect(await countPages(big)).toBe(3);
    expect(await countPages(small)).toBe(1);
    expect(big.length).toBeGreaterThan(0);
    expect(await countPages(big)).toBe(3); // still readable afterwards
    expect(await countPages(small)).toBe(1);
  });
});
