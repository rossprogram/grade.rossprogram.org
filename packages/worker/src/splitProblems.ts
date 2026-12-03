import type { Pool } from '@grade/server/db.ts';
import { many, one } from '@grade/server/db.ts';
import type { Storage } from '@grade/server/storage.ts';
import { MAX_PDF_BYTES_FOR_MODEL, MAX_SCAN_PAGES, type ProblemModel } from './ai/model.ts';
import { extractLines, looksScanned } from './ai/pdfLines.ts';

export type Start = { problemId: string; page: number; y: number };

/** Lines sent to the model at most; each line is clipped. */
const MAX_LINES = 4000;
const MAX_LINE_CHARS = 160;
/** A little room above the heading, so the band includes it. */
const ABOVE_PT = 4;

/**
 * Keep only starts that make sense: known problems, real pages, and in
 * problem order. An invalid or out-of-order start is dropped for that
 * problem only (§5.4).
 */
export function orderedStarts(problems: { id: string }[], proposed: Map<string, { page: number; y: number }>, pageCount: number): Start[] {
  const out: Start[] = [];
  let last = { page: -1, y: -1 };
  for (const p of problems) {
    const s = proposed.get(p.id);
    if (!s || !Number.isInteger(s.page) || s.page < 0 || s.page >= pageCount || !(s.y >= 0)) continue;
    if (s.page < last.page || (s.page === last.page && s.y < last.y)) continue;
    out.push({ problemId: p.id, page: s.page, y: s.y });
    last = s;
  }
  return out;
}

/**
 * `split-problems` (§5.2, §5.4). Typeset PDFs: the model picks the line
 * where each answer starts and the coordinates come from the text layer.
 * Scans: the model reads the pages and gives a page and fraction. Writes
 * model rows; a staff row is never replaced. Grading never waits on this.
 */
export async function splitProblems(deps: { db: Pool; storage: Storage; model: ProblemModel | null }, submissionId: string): Promise<string> {
  const { db, storage, model } = deps;
  const s = await one<{ pdf_key: string | null; ai_enabled: boolean; byte_size: number }>(
    db,
    `select s.pdf_key, c.ai_enabled, s.byte_size from submission s join assignment a on a.id = s.assignment_id
       join course c on c.id = a.course_id where s.id = $1 and s.processing_state = 'ready'`,
    [submissionId],
  );
  if (!s?.pdf_key) return 'not ready';
  if (!s.ai_enabled) return 'ai off for this course';
  if (!model) return 'no model configured';
  const problems = await many<{ id: string; label: string }>(
    db,
    `select p.id, p.label from problem p join submission s on s.assignment_id = p.assignment_id where s.id = $1 order by p.position`,
    [submissionId],
  );
  if (problems.length === 0) return 'no problems';
  const idOf = new Map(problems.map((p) => [p.label, p.id]));
  const labels = problems.map((p) => p.label);

  const bytes = await storage.getBytes(s.pdf_key);
  const text = await extractLines(bytes);
  const proposed = new Map<string, { page: number; y: number }>();

  if (!looksScanned(text)) {
    const lines = text.lines.slice(0, MAX_LINES);
    const starts = await model.startsInLines(lines.map((l) => l.text.slice(0, MAX_LINE_CHARS)), labels);
    for (const [label, n] of Object.entries(starts)) {
      const id = idOf.get(label);
      const line = n === null ? undefined : lines[n - 1];
      if (id && line) proposed.set(id, { page: line.page, y: Math.max(0, line.top - ABOVE_PT) });
    }
  } else {
    if (bytes.length > MAX_PDF_BYTES_FOR_MODEL || text.pageCount > MAX_SCAN_PAGES) return 'scan too large for the model';
    const starts = await model.startsInScan(bytes, labels);
    for (const [label, at] of Object.entries(starts)) {
      const id = idOf.get(label);
      if (!id || !at || !(at.fraction >= 0 && at.fraction <= 1)) continue;
      const page = at.page - 1;
      const h = text.pageHeights[page];
      if (h === undefined) continue;
      proposed.set(id, { page, y: Math.max(0, at.fraction * h - ABOVE_PT) });
    }
  }

  const starts = orderedStarts(problems, proposed, text.pageCount);
  for (const st of starts) {
    await db.query(
      `insert into problem_region (submission_id, problem_id, page, y, source) values ($1, $2, $3, $4, 'model')
       on conflict (submission_id, problem_id) do update set page = excluded.page, y = excluded.y, updated_at = now()
       where problem_region.source = 'model'`,
      [submissionId, st.problemId, st.page, st.y],
    );
  }
  return `${starts.length} of ${problems.length} found`;
}
