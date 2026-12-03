import type { Pool } from '@grade/server/db.ts';
import { one } from '@grade/server/db.ts';
import type { Storage } from '@grade/server/storage.ts';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { TexCompiler } from './texCompiler.ts';

/**
 * `process-submission` (§5.2). A PDF is opened with pdf.js and its page count
 * recorded. A TeX source is compiled first (§5.3); a failed compile keeps the
 * submission, shows the student the log, and feeds needs attention. A file
 * that can't be read is marked failed; storage and compiler outages throw so
 * pg-boss retries.
 */
/** Returns 'ready' when the PDF can be shown, so the caller can queue splitting. */
export async function processSubmission(
  deps: { db: Pool; storage: Storage; tex?: TexCompiler | null },
  submissionId: string,
): Promise<'ready' | 'failed' | 'skipped'> {
  const { db, storage } = deps;
  const s = await one<{ source_kind: 'pdf' | 'tex'; source_key: string; processing_state: string }>(
    db,
    'select source_kind, source_key, processing_state from submission where id = $1',
    [submissionId],
  );
  if (!s || s.processing_state !== 'pending') return 'skipped'; // gone or already done
  if (s.source_kind === 'tex') return compileTex(deps, submissionId, s.source_key);

  const bytes = await storage.getBytes(s.source_key);
  let pageCount: number;
  try {
    pageCount = await countPages(bytes);
  } catch (err) {
    await db.query(
      `update submission set processing_state = 'failed', processing_error = $2 where id = $1 and processing_state = 'pending'`,
      [submissionId, `This PDF could not be read: ${(err as Error).message}`.slice(0, 500)],
    );
    return 'failed';
  }
  await db.query(
    `update submission set processing_state = 'ready', pdf_key = source_key, page_count = $2
      where id = $1 and processing_state = 'pending'`,
    [submissionId, pageCount],
  );
  return 'ready';
}

export async function countPages(bytes: Uint8Array): Promise<number> {
  // pdf.js detaches the buffer it is given, and callers go on to upload the same bytes, so it gets a
  // copy. Uint8Array.from always copies; Buffer#slice (a Buffer is a Uint8Array) would only make a view.
  const task = getDocument({ data: Uint8Array.from(bytes), disableFontFace: true, verbosity: 0 });
  try {
    const doc = await task.promise;
    if (doc.numPages < 1) throw new Error('no pages');
    return doc.numPages;
  } finally {
    await task.destroy();
  }
}

async function compileTex(deps: { db: Pool; storage: Storage; tex?: TexCompiler | null }, submissionId: string, sourceKey: string) {
  const { db, storage, tex } = deps;
  if (!tex) return 'skipped'; // no compiler configured: stays pending
  const result = await tex.compile(await storage.getBytes(sourceKey));
  const dir = sourceKey.replace(/source\.tex$/, '');
  const logKey = `${dir}compile.log`;
  await storage.put(logKey, new TextEncoder().encode(result.log), 'text/plain; charset=utf-8');
  let pageCount: number | null = null;
  if (result.ok && result.pdf) {
    try {
      pageCount = await countPages(result.pdf);
    } catch {
      pageCount = null;
    }
  }
  await db.query('insert into compile_run (submission_id, state, engine, log_key, duration_ms) values ($1, $2, $3, $4, $5)', [
    submissionId,
    pageCount ? 'ok' : 'failed',
    result.engine,
    logKey,
    result.durationMs ?? null,
  ]);
  if (!pageCount) {
    await db.query(
      `update submission set processing_state = 'failed', processing_error = $2 where id = $1 and processing_state = 'pending'`,
      [submissionId, 'Your TeX did not compile. See the log below, or upload a PDF instead.'],
    );
    return 'failed';
  }
  const pdfKey = `${dir}compiled.pdf`;
  await storage.put(pdfKey, result.pdf!, 'application/pdf');
  await db.query(
    `update submission set processing_state = 'ready', pdf_key = $2, page_count = $3 where id = $1 and processing_state = 'pending'`,
    [submissionId, pdfKey, pageCount],
  );
  return 'ready';
}
