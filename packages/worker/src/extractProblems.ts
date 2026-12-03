import type { Pool } from '@grade/server/db.ts';
import { one } from '@grade/server/db.ts';
import type { Storage } from '@grade/server/storage.ts';
import { MAX_PDF_BYTES_FOR_MODEL, type ProblemModel } from './ai/model.ts';

/**
 * `extract-problems` (§5.2): propose the problem list from the problem-set
 * PDF. The proposal waits for the instructor to confirm; it never replaces
 * the problems by itself.
 */
export async function extractProblems(deps: { db: Pool; storage: Storage; model: ProblemModel | null }, assignmentId: string): Promise<string> {
  const a = await one<{ problem_set_key: string | null; ai_enabled: boolean }>(
    deps.db,
    `select a.problem_set_key, c.ai_enabled from assignment a join course c on c.id = a.course_id where a.id = $1`,
    [assignmentId],
  );
  if (!a?.problem_set_key) return 'no problem set';
  if (!a.ai_enabled) return 'ai off for this course';
  if (!deps.model) return 'no model configured';
  const bytes = await deps.storage.getBytes(a.problem_set_key);
  if (bytes.length > MAX_PDF_BYTES_FOR_MODEL) return 'problem set too large for the model';
  const labels = [...new Set((await deps.model.extractProblems(bytes)).map((l) => l.slice(0, 20)))].slice(0, 100);
  if (labels.length === 0) return 'no problems found';
  await deps.db.query('update assignment set proposed_problems = $2, proposed_at = now() where id = $1', [assignmentId, JSON.stringify(labels)]);
  return `proposed ${labels.length}`;
}
