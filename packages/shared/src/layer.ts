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
  purple: '#6a2bd9',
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

export type Anchor =
  | { kind: 'submission' }
  | { kind: 'problem'; problemId: string }
  | { kind: 'point'; page: number; x: number; y: number };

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
