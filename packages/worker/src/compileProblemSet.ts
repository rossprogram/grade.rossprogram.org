import type { Pool } from '@grade/server/db.ts';
import { one } from '@grade/server/db.ts';
import type { Storage } from '@grade/server/storage.ts';
import { countPages } from './processSubmission.ts';
import type { TexCompiler } from './texCompiler.ts';

/**
 * `compile-problem-set`: a problem set uploaded as TeX becomes the PDF
 * students see. The log is kept for the instructor either way. A newer
 * upload wins: results for a source that is no longer current are dropped.
 * Returns 'ready' when the PDF is published, so the caller can propose the
 * problem list from it.
 */
export async function compileProblemSet(
  deps: { db: Pool; storage: Storage; tex: TexCompiler | null },
  assignmentId: string,
  sourceKey: string,
): Promise<'ready' | 'failed' | 'skipped'> {
  const { db, storage, tex } = deps;
  const current = async () =>
    (await one<{ problem_set_source_key: string | null }>(db, 'select problem_set_source_key from assignment where id = $1', [assignmentId]))
      ?.problem_set_source_key === sourceKey;
  if (!(await current())) return 'skipped';
  if (!tex) return 'skipped'; // no compiler configured: stays "compiling"

  const result = await tex.compile(await storage.getBytes(sourceKey));
  const base = sourceKey.replace(/\.tex$/, '');
  const logKey = `${base}.log`;
  await storage.put(logKey, new TextEncoder().encode(result.log), 'text/plain; charset=utf-8');

  let ok = false;
  if (result.ok && result.pdf) ok = await countPages(result.pdf).then((n) => n > 0, () => false);
  const pdfKey = `${base}.pdf`;
  if (ok) await storage.put(pdfKey, result.pdf!, 'application/pdf');

  // Publish only if this upload is still the current one.
  const r = await db.query(
    `update assignment set problem_set_state = $3, problem_set_log_key = $4, problem_set_key = $5
      where id = $1 and problem_set_source_key = $2`,
    [assignmentId, sourceKey, ok ? 'ready' : 'failed', logKey, ok ? pdfKey : null],
  );
  if (!r.rowCount) return 'skipped';
  return ok ? 'ready' : 'failed';
}
