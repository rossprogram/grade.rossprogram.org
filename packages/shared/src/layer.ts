// The Yjs document schema for one feedback layer (ARCHITECTURE.md §4.1).
// Fixed during build step 1: the pen spike writes strokes in exactly this
// shape, and the server's update validator (§4.2) checks against it.

import * as Y from 'yjs';

export const PEN_COLORS = ['purple', 'black', 'orange'] as const;
export type PenColor = (typeof PEN_COLORS)[number];

export const INK_TOOLS = ['pen', 'highlighter'] as const;
export type InkTool = (typeof INK_TOOLS)[number];

/** Display values for each pen colour. Purple means "staff wrote here". */
export const INK_RGB: Record<PenColor, string> = {
  purple: '#6d28d9',
  black: '#111111',
  orange: '#e8590c',
};

/**
 * One stroke, written once on pen-up as a plain value (never a shared type).
 * Coordinates are PDF points, top-left origin, after the page's rotation.
 */
export type Stroke = {
  page: number; // zero-based page index
  tool: InkTool;
  color: PenColor;
  width: number; // nominal diameter in PDF points
  points: number[]; // flat [x, y, pressure, x, y, pressure, ...]
  author: string; // person id
  at: number; // ms since epoch
};

/**
 * Where a note is attached. A point (pinned) note also records the problem the
 * grader was on when pinning, so students see it under that problem **(new)**.
 */
export type Anchor =
  | { kind: 'submission' }
  | { kind: 'problem'; problemId: string }
  | { kind: 'point'; page: number; x: number; y: number; problemId?: string };

export type Review = { by: string; at: number };

/** Caps enforced by the validator; the client stays under them too. */
export const MAX_STROKE_POINTS = 8000; // samples, i.e. points.length / 3
export const MAX_NOTE_BODY = 20_000; // characters
export const MAX_STROKE_WIDTH = 64;

export function strokesOf(doc: Y.Doc): Y.Map<Stroke> {
  return doc.getMap<Stroke>('strokes');
}

export function notesOf(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap<Y.Map<unknown>>('notes');
}

export function reviewsOf(doc: Y.Doc): Y.Map<Review> {
  return doc.getMap<Review>('reviews');
}

/** Round a sample so stored strokes stay compact (0.01pt is far below ink width). */
export function quantizePoint(x: number, y: number, pressure: number): [number, number, number] {
  return [Math.round(x * 100) / 100, Math.round(y * 100) / 100, Math.round(pressure * 1000) / 1000];
}

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Structural check for a stroke value. With `author`, also requires the
 * stroke to be attributed to that person (the server passes the connection's
 * person so nobody can write ink in someone else's name).
 */
export function validateStroke(v: unknown, opts: { author?: string; pageCount?: number } = {}): v is Stroke {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const s = v as Record<string, unknown>;
  const keys = Object.keys(s);
  if (keys.length !== 7) return false;
  if (!Number.isInteger(s.page) || (s.page as number) < 0) return false;
  if (opts.pageCount !== undefined && (s.page as number) >= opts.pageCount) return false;
  if (!INK_TOOLS.includes(s.tool as InkTool)) return false;
  if (!PEN_COLORS.includes(s.color as PenColor)) return false;
  if (!isFiniteNumber(s.width) || s.width <= 0 || s.width > MAX_STROKE_WIDTH) return false;
  if (typeof s.author !== 'string' || s.author.length === 0) return false;
  if (opts.author !== undefined && s.author !== opts.author) return false;
  if (!isFiniteNumber(s.at)) return false;
  const pts = s.points;
  if (!Array.isArray(pts) || pts.length === 0 || pts.length % 3 !== 0) return false;
  if (pts.length / 3 > MAX_STROKE_POINTS) return false;
  for (let i = 0; i < pts.length; i += 3) {
    const p = pts[i + 2];
    if (!isFiniteNumber(pts[i]) || !isFiniteNumber(pts[i + 1]) || !isFiniteNumber(p) || p < 0 || p > 1) return false;
  }
  return true;
}

// ── Notes ──────────────────────────────────────────────────────────────
// notes : Y.Map<noteId, Y.Map{ author: string, anchor: Anchor, createdAt: number, body: Y.Text }>

export const NOTE_KEYS = ['author', 'anchor', 'createdAt', 'body'] as const;

export type NoteView = { id: string; author: string; anchor: Anchor; createdAt: number; body: string };

export function validateAnchor(
  v: unknown,
  ctx: { problemIds?: ReadonlySet<string>; pageCount?: number | null } = {},
): v is Anchor {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const a = v as Record<string, unknown>;
  const knownProblem = (id: unknown) => typeof id === 'string' && (!ctx.problemIds || ctx.problemIds.has(id));
  switch (a.kind) {
    case 'submission':
      return Object.keys(a).length === 1;
    case 'problem':
      return Object.keys(a).length === 2 && knownProblem(a.problemId);
    case 'point': {
      const keys = Object.keys(a).filter((k) => k !== 'problemId');
      if (keys.length !== 4 || (a.problemId !== undefined && !knownProblem(a.problemId))) return false;
      if (!Number.isInteger(a.page) || (a.page as number) < 0) return false;
      if (ctx.pageCount != null && (a.page as number) >= ctx.pageCount) return false;
      return isFiniteNumber(a.x) && isFiniteNumber(a.y) && a.x >= 0 && a.y >= 0 && a.x < 20_000 && a.y < 20_000;
    }
    default:
      return false;
  }
}

/** Create a note in one transaction. */
export function addNote(doc: Y.Doc, id: string, note: { author: string; anchor: Anchor; body?: string }, origin?: unknown) {
  doc.transact(() => {
    const m = new Y.Map<unknown>();
    m.set('author', note.author);
    m.set('anchor', note.anchor);
    m.set('createdAt', Date.now());
    m.set('body', new Y.Text(note.body ?? ''));
    notesOf(doc).set(id, m);
  }, origin);
}

export function readNote(id: string, m: Y.Map<unknown>): NoteView | null {
  const body = m.get('body');
  const anchor = m.get('anchor') as Anchor | undefined;
  if (!(body instanceof Y.Text) || !anchor) return null;
  return {
    id,
    author: String(m.get('author') ?? ''),
    anchor,
    createdAt: Number(m.get('createdAt') ?? 0),
    body: body.toString(),
  };
}

export function readNotes(doc: Y.Doc): NoteView[] {
  const out: NoteView[] = [];
  notesOf(doc).forEach((m, id) => {
    const n = readNote(id, m);
    if (n) out.push(n);
  });
  return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/** The problem a note counts toward on the student's squares, if any. */
export function noteProblem(a: Anchor): string | null {
  if (a.kind === 'problem') return a.problemId;
  if (a.kind === 'point') return a.problemId ?? null;
  return null;
}

// ── Ink and problems ───────────────────────────────────────────────────
// A problem's region starts at its marked point and runs to the next
// problem's start (ARCHITECTURE.md §5.4). A stroke belongs to the problem
// whose region holds its vertical middle; ink above every start belongs to none.

export type RegionStart = { problemId: string; page: number; y: number };

/** Where a stroke sits, for matching to a region: its page and the middle of its height. */
export function strokeAnchor(s: Pick<Stroke, 'page' | 'points'>): { page: number; y: number } {
  let y0 = Infinity;
  let y1 = -Infinity;
  for (let i = 1; i < s.points.length; i += 3) {
    const y = s.points[i]!;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return { page: s.page, y: (y0 + y1) / 2 };
}

export function problemAt(regions: readonly RegionStart[], page: number, y: number): string | null {
  let best: RegionStart | null = null;
  for (const r of regions) {
    const starts = r.page < page || (r.page === page && r.y <= y);
    if (starts && (!best || r.page > best.page || (r.page === best.page && r.y > best.y))) best = r;
  }
  return best?.problemId ?? null;
}

/** The problems that have ink in their regions. */
export function problemsWithInk(strokes: Iterable<Pick<Stroke, 'page' | 'points'>>, regions: readonly RegionStart[]): Set<string> {
  const out = new Set<string>();
  if (regions.length === 0) return out;
  for (const s of strokes) {
    const a = strokeAnchor(s);
    const p = problemAt(regions, a.page, a.y);
    if (p) out.add(p);
  }
  return out;
}
