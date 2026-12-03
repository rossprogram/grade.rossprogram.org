import * as Y from 'yjs';
import { noteProblem, readNotes, reviewsOf, strokeAnchor, strokesOf } from '@grade/shared';
import { many, one, tx, type Pool, type Queryable } from '../db.ts';

/** Load a layer's document: the latest snapshot plus later updates (§4.2). */
export async function loadDoc(db: Queryable, layerId: string): Promise<{ doc: Y.Doc; lastSeq: number; pending: number }> {
  const doc = new Y.Doc();
  const snap = await one<{ state: Buffer; through_seq: number }>(
    db,
    'select state, through_seq from ydoc_snapshot where layer_id = $1',
    [layerId],
  );
  if (snap) Y.applyUpdate(doc, snap.state, 'load');
  const updates = await many<{ seq: number; update: Buffer }>(
    db,
    'select seq, update from ydoc_update where layer_id = $1 and seq > $2 order by seq',
    [layerId, snap?.through_seq ?? 0],
  );
  if (updates.length) Y.applyUpdate(doc, Y.mergeUpdates(updates.map((u) => u.update)), 'load');
  return { doc, lastSeq: updates.at(-1)?.seq ?? snap?.through_seq ?? 0, pending: updates.length };
}

export async function appendUpdate(db: Queryable, layerId: string, update: Uint8Array): Promise<number> {
  const r = await one<{ seq: number }>(db, 'insert into ydoc_update (layer_id, update) values ($1, $2) returning seq', [
    layerId,
    Buffer.from(update),
  ]);
  return r!.seq;
}

/** Fold every update so far into the snapshot. */
export async function compact(db: Pool, layerId: string, doc: Y.Doc, throughSeq: number): Promise<void> {
  if (throughSeq === 0) return;
  await tx(db, async (c) => {
    await c.query(
      `insert into ydoc_snapshot (layer_id, state, through_seq) values ($1, $2, $3)
       on conflict (layer_id) do update set state = excluded.state, through_seq = excluded.through_seq, created_at = now()
       where ydoc_snapshot.through_seq < excluded.through_seq`,
      [layerId, Buffer.from(Y.encodeStateAsUpdate(doc)), throughSeq],
    );
    await c.query('delete from ydoc_update where layer_id = $1 and seq <= $2', [layerId, throughSeq]);
  });
}

/**
 * Rewrite the `note` and `problem_review` rows for a layer from its document
 * (§4.3). The document is authoritative; these rows serve queries that must
 * not load documents (squares, progress grid, comment bank).
 */
export async function projectLayer(db: Pool, layerId: string, doc: Y.Doc): Promise<void> {
  const notes = readNotes(doc);
  const reviews: [string, { by: string; at: number }][] = [];
  reviewsOf(doc).forEach((v, k) => reviews.push([k, v]));
  await tx(db, async (c) => {
    const valid = new Set(
      (
        await many<{ id: string }>(
          c,
          `select p.id from problem p join submission s on s.assignment_id = p.assignment_id
             join feedback_layer l on l.submission_id = s.id where l.id = $1`,
          [layerId],
        )
      ).map((r) => r.id),
    );
    const people = new Set((await many<{ id: string }>(c, 'select id from person where id = any($1::uuid[])', [
      [...new Set([...notes.map((n) => n.author), ...reviews.map(([, v]) => v.by)])].filter(isUuidLike),
    ])).map((r) => r.id));
    await c.query('delete from note where layer_id = $1', [layerId]);
    await c.query('delete from problem_review where layer_id = $1', [layerId]);
    await c.query('delete from ink_mark where layer_id = $1', [layerId]);
    const marks: { id: string; page: number; y: number }[] = [];
    strokesOf(doc).forEach((s, id) => marks.push({ id, ...strokeAnchor(s) }));
    if (marks.length) {
      await c.query(
        `insert into ink_mark (layer_id, stroke_id, page, y)
         select $1, * from unnest($2::text[], $3::int[], $4::real[])`,
        [layerId, marks.map((m) => m.id), marks.map((m) => m.page), marks.map((m) => m.y)],
      );
    }
    for (const n of notes) {
      const problem = noteProblem(n.anchor);
      const pt = n.anchor.kind === 'point' ? n.anchor : null;
      await c.query(
        `insert into note (layer_id, note_id, author_id, anchor_kind, problem_id, page, x, y, body, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_timestamp($10 / 1000.0))`,
        [
          layerId,
          n.id,
          people.has(n.author) ? n.author : null,
          n.anchor.kind,
          problem && valid.has(problem) ? problem : null,
          pt?.page ?? null,
          pt?.x ?? null,
          pt?.y ?? null,
          n.body,
          n.createdAt,
        ],
      );
    }
    for (const [problemId, v] of reviews) {
      if (!valid.has(problemId)) continue;
      await c.query(
        `insert into problem_review (layer_id, problem_id, reviewed_by, reviewed_at)
         values ($1, $2, $3, to_timestamp($4 / 1000.0))`,
        [layerId, problemId, people.has(v.by) ? v.by : null, v.at],
      );
    }
  });
}

const isUuidLike = (s: string) => /^[0-9a-f-]{36}$/i.test(s);
