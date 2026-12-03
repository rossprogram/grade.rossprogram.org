import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MAX_NOTE_BODY, type Stroke, NOTE_KEYS, notesOf, reviewsOf, strokesOf, validateAnchor, validateStroke } from '@grade/shared';
import { checkUpdate, type WriteContext } from '../src/layers/validate.ts';

// Random edits against the layer validator. Staff clients make batches of
// edits, some allowed and some not, some from clients that are behind, some
// with corrupted bytes or another client's Yjs id. After every update the
// server accepts, an independent check of its document must hold:
//
//  - only strokes, notes and reviews have content;
//  - a stroke never changes once written, and a new one is valid and by the writer;
//  - a note keeps exactly its fields, its author and creation time; a new one
//    is by the writer; its anchor is valid; its body is plain text within the limit;
//  - a review is on a known problem, and a changed one is by the writer.
//
// And a batch of only allowed edits from an up-to-date client is accepted.

const G = 'grader-id';
const I = 'instructor-id';
const PROBLEMS = ['p1', 'p2'];
const PAGES = 3;
const ctxFor = (person: string): WriteContext => ({ person, problemIds: new Set(PROBLEMS), pageCount: PAGES });

function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, pick: <T,>(xs: readonly T[]): T => xs[int(xs.length)]!, chance: (p: number) => next() < p };
}
type R = ReturnType<typeof prng>;

const goodStroke = (r: R, author: string): Stroke => ({
  page: r.int(PAGES),
  tool: r.pick(['pen', 'highlighter'] as const),
  color: r.pick(['purple', 'black', 'orange'] as const),
  width: 1 + r.int(10),
  points: [r.int(500), r.int(700), r.next(), r.int(500), r.int(700), r.next()],
  author,
  at: Date.now(),
});
const goodAnchor = (r: R) =>
  r.pick([
    () => ({ kind: 'submission' }),
    () => ({ kind: 'problem', problemId: r.pick(PROBLEMS) }),
    () => ({ kind: 'point', page: r.int(PAGES), x: r.int(500), y: r.int(700), problemId: r.pick(PROBLEMS) }),
  ])();
const newNote = (author: unknown, anchor: unknown, body: unknown = new Y.Text('hi'), extra?: [string, unknown]) => {
  const m = new Y.Map<unknown>();
  m.set('author', author);
  m.set('anchor', anchor);
  m.set('createdAt', Date.now());
  if (body !== undefined) m.set('body', body);
  if (extra) m.set(extra[0], extra[1]);
  return m;
};

let n = 0;
const fresh = () => `k${n++}`;

/** One edit: what it does to a client's document, and whether a writer may do it. */
type Op = { name: string; allowed: boolean; run: (d: Y.Doc, me: string, other: string) => void };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const anyKey = (r: R, m: Y.Map<any>) => (m.size ? r.pick([...m.keys()]) : null);

const OPS = (r: R): Op[] => [
  // Allowed.
  { name: 'add stroke', allowed: true, run: (d, me) => strokesOf(d).set(fresh(), goodStroke(r, me)) },
  { name: 'erase any stroke', allowed: true, run: (d) => { const k = anyKey(r, strokesOf(d)); if (k) strokesOf(d).delete(k); } },
  { name: 'add note', allowed: true, run: (d, me) => notesOf(d).set(fresh(), newNote(me, goodAnchor(r))) },
  { name: 'edit any note body', allowed: true, run: (d) => {
    const k = anyKey(r, notesOf(d)); if (!k) return;
    const t = notesOf(d).get(k)?.get?.('body');
    if (!(t instanceof Y.Text)) return;
    if (r.chance(0.5) || t.length === 0) t.insert(r.int(t.length + 1), 'more words ');
    else t.delete(r.int(t.length), 1);
  } },
  { name: 'move any note', allowed: true, run: (d) => { const k = anyKey(r, notesOf(d)); if (k) notesOf(d).get(k)?.set?.('anchor', goodAnchor(r)); } },
  { name: 'delete any note', allowed: true, run: (d) => { const k = anyKey(r, notesOf(d)); if (k) notesOf(d).delete(k); } },
  { name: 'mark a problem', allowed: true, run: (d, me) => reviewsOf(d).set(r.pick(PROBLEMS), { by: me, at: Date.now() }) },
  { name: 'unmark a problem', allowed: true, run: (d) => reviewsOf(d).delete(r.pick(PROBLEMS)) },

  // Not allowed.
  { name: 'stroke by someone else', allowed: false, run: (d, _me, other) => strokesOf(d).set(fresh(), goodStroke(r, other)) },
  { name: 'stroke on a missing page', allowed: false, run: (d, me) => strokesOf(d).set(fresh(), { ...goodStroke(r, me), page: PAGES + r.int(5) }) },
  { name: 'stroke with an extra field', allowed: false, run: (d, me) => strokesOf(d).set(fresh(), { ...goodStroke(r, me), grade: 'A' } as never) },
  { name: 'stroke with bad points', allowed: false, run: (d, me) => strokesOf(d).set(fresh(), { ...goodStroke(r, me), points: [1, 2, 5] }) },
  { name: 'stroke as a shared type', allowed: false, run: (d) => strokesOf(d).set(fresh(), new Y.Map() as never) },
  { name: 'overwrite a stroke', allowed: false, run: (d, me) => { const k = anyKey(r, strokesOf(d)); if (k) strokesOf(d).set(k, goodStroke(r, me)); else strokesOf(d).set(fresh(), goodStroke(r, 'x')); } },
  { name: 'note by someone else', allowed: false, run: (d, _me, other) => notesOf(d).set(fresh(), newNote(other, goodAnchor(r))) },
  { name: 'note on an unknown problem', allowed: false, run: (d, me) => notesOf(d).set(fresh(), newNote(me, { kind: 'problem', problemId: 'nope' })) },
  { name: 'note without a body', allowed: false, run: (d, me) => notesOf(d).set(fresh(), newNote(me, goodAnchor(r), undefined)) },
  { name: 'note with a string body', allowed: false, run: (d, me) => notesOf(d).set(fresh(), newNote(me, goodAnchor(r), 'plain')) },
  { name: 'note with an extra field', allowed: false, run: (d, me) => notesOf(d).set(fresh(), newNote(me, goodAnchor(r), new Y.Text(''), ['score', 3])) },
  { name: 'note too long', allowed: false, run: (d, me) => notesOf(d).set(fresh(), newNote(me, goodAnchor(r), new Y.Text('x'.repeat(MAX_NOTE_BODY + 1)))) },
  { name: 'note body grown too long', allowed: false, run: (d, me) => {
    const k = anyKey(r, notesOf(d));
    const t = k ? notesOf(d).get(k)?.get?.('body') : null;
    if (t instanceof Y.Text) t.insert(0, 'x'.repeat(MAX_NOTE_BODY + 1));
    else notesOf(d).set(fresh(), newNote(me, goodAnchor(r), new Y.Text('x'.repeat(MAX_NOTE_BODY + 1))));
  } },
  { name: 'rewrite a note’s author or date', allowed: false, run: (d, me, other) => {
    const k = anyKey(r, notesOf(d));
    if (k && notesOf(d).get(k) instanceof Y.Map) notesOf(d).get(k)!.set(r.pick(['author', 'createdAt']), r.chance(0.5) ? other : 0);
    else notesOf(d).set(fresh(), newNote(other, goodAnchor(r)));
  } },
  { name: 'remove a note’s field', allowed: false, run: (d, _me, other) => {
    const k = anyKey(r, notesOf(d));
    if (k && notesOf(d).get(k) instanceof Y.Map) notesOf(d).get(k)!.delete(r.pick(['author', 'createdAt', 'body', 'anchor']));
    else notesOf(d).set(fresh(), newNote(other, goodAnchor(r)));
  } },
  { name: 'move a note somewhere invalid', allowed: false, run: (d, _me, other) => {
    const k = anyKey(r, notesOf(d));
    if (k && notesOf(d).get(k) instanceof Y.Map) notesOf(d).get(k)!.set('anchor', { kind: 'point', page: 99, x: 1, y: 1 });
    else notesOf(d).set(fresh(), newNote(other, goodAnchor(r)));
  } },
  { name: 'replace a note', allowed: false, run: (d, me, other) => {
    const k = anyKey(r, notesOf(d));
    notesOf(d).set(k ?? fresh(), newNote(k ? me : other, goodAnchor(r)));
  } },
  { name: 'formatting or an embed in a note body', allowed: false, run: (d, me) => {
    const k = anyKey(r, notesOf(d));
    const t = k ? notesOf(d).get(k)?.get?.('body') : null;
    if (!(t instanceof Y.Text)) return void notesOf(d).set(fresh(), newNote(me, goodAnchor(r), r.chance(0.5) ? embedText() : formattedText()));
    if (r.chance(0.5)) t.insertEmbed(0, { big: 'x'.repeat(1000) });
    else t.insert(0, 'bold', { bold: true });
  } },
  { name: 'note as a plain value', allowed: false, run: (d, me) => notesOf(d).set(fresh(), { author: me } as never) },
  { name: 'review by someone else', allowed: false, run: (d, _me, other) => reviewsOf(d).set(r.pick(PROBLEMS), { by: other, at: 1 }) },
  { name: 'review of an unknown problem', allowed: false, run: (d, me) => reviewsOf(d).set('nope', { by: me, at: 1 }) },
  { name: 'review with an extra field', allowed: false, run: (d, me) => reviewsOf(d).set(r.pick(PROBLEMS), { by: me, at: 1, ok: true } as never) },
  { name: 'some other top-level type', allowed: false, run: (d) => r.pick([() => d.getMap('grades').set('a', 1), () => d.getText('t').insert(0, 'x'), () => d.getArray('xs').push([1])])() },
];

function embedText() {
  const t = new Y.Text();
  t.insertEmbed(0, { x: 1 });
  return t;
}
function formattedText() {
  const t = new Y.Text();
  t.insert(0, 'bold', { bold: true });
  return t;
}

/** Plain JSON of what the oracle compares, per type. */
function snapshot(d: Y.Doc) {
  const strokes = new Map([...strokesOf(d).entries()].map(([k, v]) => [k, JSON.stringify(v)]));
  const notes = new Map(
    [...notesOf(d).entries()].map(([k, m]) => [k, m instanceof Y.Map ? { author: m.get('author'), createdAt: m.get('createdAt') } : null]),
  );
  const reviews = new Map([...reviewsOf(d).entries()].map(([k, v]) => [k, JSON.stringify(v)]));
  return { strokes, notes, reviews };
}

/** The independent check: what's wrong with `after`, given `before` and who wrote. */
function violations(before: ReturnType<typeof snapshot>, after: Y.Doc, writer: string): string[] {
  const out: string[] = [];
  for (const [name, type] of after.share) {
    if (['strokes', 'notes', 'reviews'].includes(name)) continue;
    if (type._start !== null || type._map.size > 0) out.push(`content in top-level ${name}`);
  }
  for (const [k, v] of strokesOf(after).entries()) {
    const was = before.strokes.get(k);
    if (was !== undefined) {
      if (was !== JSON.stringify(v)) out.push(`stroke ${k} changed`);
    } else if (!validateStroke(v, { author: writer, pageCount: PAGES })) out.push(`new stroke ${k} invalid or not by the writer`);
  }
  for (const [k, m] of notesOf(after).entries()) {
    if (!(m instanceof Y.Map)) {
      out.push(`note ${k} is not a map`);
      continue;
    }
    if ([...m.keys()].sort().join() !== [...NOTE_KEYS].sort().join()) out.push(`note ${k} has fields ${[...m.keys()]}`);
    const was = before.notes.get(k);
    if (was) {
      if (was.author !== m.get('author') || was.createdAt !== m.get('createdAt')) out.push(`note ${k} author or date changed`);
    } else if (m.get('author') !== writer) out.push(`new note ${k} not by the writer`);
    if (!validateAnchor(m.get('anchor'), { problemIds: new Set(PROBLEMS), pageCount: PAGES })) out.push(`note ${k} anchor invalid`);
    const body = m.get('body');
    if (!(body instanceof Y.Text)) out.push(`note ${k} body not text`);
    else {
      if (body.length > MAX_NOTE_BODY) out.push(`note ${k} too long`);
      if (body.toDelta().some((op: { insert: unknown; attributes?: unknown }) => typeof op.insert !== 'string' || op.attributes)) {
        out.push(`note ${k} body not plain text`);
      }
    }
  }
  for (const [k, v] of reviewsOf(after).entries()) {
    if (!PROBLEMS.includes(k)) out.push(`review of unknown ${k}`);
    const s = JSON.stringify(v);
    const ok = typeof v === 'object' && v !== null && Object.keys(v).length === 2 && typeof v.at === 'number';
    if (!ok) out.push(`review ${k} malformed`);
    else if (before.reviews.get(k) !== s && v.by !== writer) out.push(`review ${k} changed, not by the writer`);
  }
  return out;
}

/** A client: a document synced from the server, which sends what its transactions produce. */
function client(server: Y.Doc, clientID?: number) {
  const d = new Y.Doc();
  if (clientID !== undefined) d.clientID = clientID;
  Y.applyUpdate(d, Y.encodeStateAsUpdate(server));
  return d;
}
function edit(d: Y.Doc, fn: () => void): Uint8Array | null {
  let out: Uint8Array | null = null;
  const h = (u: Uint8Array) => (out = out ? Y.mergeUpdates([out, u]) : u);
  d.on('update', h);
  try {
    d.transact(fn);
  } finally {
    d.off('update', h);
  }
  return out;
}

function run(seed: number, steps: number) {
  const r = prng(seed);
  const ops = OPS(r);
  const server = new Y.Doc();
  const stale = new Map<string, Y.Doc>(); // clients that stopped hearing from the server
  const stats = { accepted: 0, rejected: 0, wronglyRejected: [] as string[], broken: [] as string[] };

  for (let step = 0; step < steps; step++) {
    const writer = r.chance(0.5) ? G : I;
    const other = writer === G ? I : G;
    const kind = r.next();
    // Mostly up to date; sometimes behind; sometimes using another client's Yjs id.
    const isStale = kind < 0.15 && stale.has(writer);
    const impersonating = !isStale && kind < 0.22;
    const d = isStale ? stale.get(writer)! : client(server, impersonating ? (server.store.clients.keys().next().value ?? 1) : undefined);
    if (kind > 0.93) {
      // Out of order: a forbidden edit sent before the allowed one it depends on. The
      // server can't check it yet; if it held it, the second would let it in unchecked.
      const d2 = client(server);
      const first = edit(d2, () => r.pick(ops.filter((o) => o.allowed)).run(d2, writer, other));
      const second = edit(d2, () => r.pick(ops.filter((o) => !o.allowed)).run(d2, writer, other));
      if (!first || !second) continue;
      for (const [u, what] of [[second, 'held-back forbidden edit'], [first, 'the edit it depends on']] as const) {
        const before = snapshot(server);
        const err = checkUpdate(server, u, ctxFor(writer));
        if (err) stats.rejected++;
        else {
          stats.accepted++;
          Y.applyUpdate(server, u);
          for (const v of violations(before, server, writer)) stats.broken.push(`seed ${seed} step ${step} (${what}): ${v}`);
        }
      }
      continue;
    }
    const batch = Array.from({ length: 1 + r.int(3) }, () => (r.chance(0.6) ? r.pick(ops.filter((o) => o.allowed)) : r.pick(ops)));
    let update = edit(d, () => batch.forEach((o) => o.run(d, writer, other)));
    if (!update) continue;
    const corrupt = r.chance(0.08);
    if (corrupt) {
      update = update.slice();
      for (let i = 0; i < 1 + r.int(4); i++) update[r.int(update.length)] = r.int(256);
    }

    const before = snapshot(server);
    let err: string | null;
    try {
      err = checkUpdate(server, update, ctxFor(writer));
    } catch (e) {
      stats.broken.push(`step ${step}: checkUpdate threw ${(e as Error).message}`);
      continue;
    }
    const label = `seed ${seed} step ${step} [${batch.map((o) => o.name).join(', ')}]${isStale ? ' (stale)' : ''}${impersonating ? ' (impersonating)' : ''}${corrupt ? ' (corrupt)' : ''}`;
    if (err) {
      stats.rejected++;
      if (batch.every((o) => o.allowed) && !isStale && !impersonating && !corrupt) stats.wronglyRejected.push(`${label}: ${err}`);
    } else {
      stats.accepted++;
      Y.applyUpdate(server, update);
      for (const v of violations(before, server, writer)) stats.broken.push(`${label}: ${v}`);
    }
    if (!isStale && !impersonating && r.chance(0.1)) stale.set(writer, d);
  }
  return { stats, server };
}

describe('random edits against the layer validator', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('seed %i: nothing forbidden gets in, nothing allowed is refused', (seed) => {
    const { stats, server } = run(seed, 600);
    expect(stats.broken.slice(0, 5)).toEqual([]);
    expect(stats.wronglyRejected.slice(0, 5)).toEqual([]);
    // The run did real work both ways.
    expect(stats.accepted).toBeGreaterThan(100);
    expect(stats.rejected).toBeGreaterThan(50);
    expect(strokesOf(server).size + notesOf(server).size).toBeGreaterThan(0);
  });
});
