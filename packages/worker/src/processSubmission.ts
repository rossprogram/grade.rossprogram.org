import type { Pool } from '@grade/server/db.ts';
import { one } from '@grade/server/db.ts';
import type { Storage } from '@grade/server/storage.ts';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

/**
 * `process-submission` (§5.2), PDF branch. Opens the file with pdf.js and
 * records its page count. A file pdf.js can't open is marked failed, which
 * feeds the needs-attention list; storage errors throw so pg-boss retries.
 * TeX sources wait for the compile step (build step 4).
 */
/** Returns 'ready' when the PDF can be shown, so the caller can queue splitting. */
export async function processSubmission(deps: { db: Pool; storage: Storage }, submissionId: string): Promise<'ready' | 'failed' | 'skipped'> {
  const { db, storage } = deps;
  const s = await one<{ source_kind: 'pdf' | 'tex'; source_key: string; processing_state: string }>(
    db,
    'select source_kind, source_key, processing_state from submission where id = $1',
    [submissionId],
  );
  if (!s || s.processing_state !== 'pending') return 'skipped'; // gone or already done
  if (s.source_kind === 'tex') return 'skipped'; // compiled in build step 4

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
  const task = getDocument({ data: bytes, disableFontFace: true, verbosity: 0 });
  try {
    const doc = await task.promise;
    if (doc.numPages < 1) throw new Error('no pages');
    return doc.numPages;
  } finally {
    await task.destroy();
  }
}
