import { createHash, randomUUID } from 'node:crypto';
import type * as Y from 'yjs';
import { addNote, notesOf, readNotes, serializeFeedbackTex, type TexBlock } from '@grade/shared';

// feedback.tex ↔ the live document (ARCHITECTURE.md §6). Only unpinned,
// non-empty notes take part; ink, pins and empty notes are never touched.

type Unpinned = { id: string; key: string; problemLabel: string | null; text: string };

/** Unpinned notes in file order: general first, then problems by position. */
export function unpinnedNotes(doc: Y.Doc, problems: { id: string; label: string }[]): Unpinned[] {
  const label = new Map(problems.map((p) => [p.id, p.label]));
  const order = new Map(problems.map((p, i) => [p.id, i]));
  const notes = readNotes(doc).filter((n) => n.body.trim());
  const general = notes.filter((n) => n.anchor.kind === 'submission');
  const onProblems = notes
    .filter((n) => n.anchor.kind === 'problem' && label.has(n.anchor.problemId))
    .sort((a, b) => order.get(problemOf(a))! - order.get(problemOf(b))! || a.createdAt - b.createdAt);
  return [
    ...general.map((n) => ({ id: n.id, key: 'general', problemLabel: null, text: n.body.trim() })),
    ...onProblems.map((n) => ({ id: n.id, key: problemOf(n), problemLabel: label.get(problemOf(n))!, text: n.body.trim() })),
  ];
}

const problemOf = (n: { anchor: { kind: string; problemId?: string } }) => n.anchor.problemId!;

export function feedbackTexOf(doc: Y.Doc, problems: { id: string; label: string }[]): string {
  return serializeFeedbackTex(unpinnedNotes(doc, problems).map((n) => ({ problem: n.problemLabel, text: n.text })));
}

/** The ETag covers only the file's text, so ink or a new pin never causes a conflict. */
export function etagOf(text: string): string {
  return `"${createHash('sha256').update(text).digest('hex').slice(0, 32)}"`;
}

/**
 * Apply a parsed file. Notes are matched by anchor and order: unchanged text
 * keeps its note and author; changed or new text becomes a note by `owner`;
 * notes no longer in the file are removed. Runs inside the caller's transaction.
 */
export function applyTexBlocks(
  doc: Y.Doc,
  blocks: TexBlock[],
  problems: { id: string; label: string }[],
  owner: string,
): { kept: number; written: number; removed: number } {
  const idOf = new Map(problems.map((p) => [p.label, p.id]));
  const existing = unpinnedNotes(doc, problems);
  const keyOf = (b: TexBlock) => (b.problem === null ? 'general' : idOf.get(b.problem)!);
  const keys = new Set([...existing.map((n) => n.key), ...blocks.map(keyOf)]);
  const notes = notesOf(doc);
  const stats = { kept: 0, written: 0, removed: 0 };
  let createdAt = Date.now();
  for (const key of keys) {
    const old = existing.filter((n) => n.key === key);
    const wanted = blocks.filter((b) => keyOf(b) === key).map((b) => b.text.trim());
    for (let i = 0; i < Math.max(old.length, wanted.length); i++) {
      const o = old[i];
      const w = wanted[i];
      if (o && w !== undefined && o.text === w) {
        stats.kept++;
        continue;
      }
      if (o) notes.delete(o.id);
      if (w === undefined) {
        stats.removed++;
        continue;
      }
      const id = randomUUID();
      addNote(doc, id, { author: owner, anchor: key === 'general' ? { kind: 'submission' } : { kind: 'problem', problemId: key }, body: w });
      // Distinct, increasing times keep file order among notes written together.
      notes.get(id)!.set('createdAt', createdAt++);
      stats.written++;
    }
  }
  return stats;
}
