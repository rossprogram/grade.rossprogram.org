import { quantizePoint, type Stroke } from '@grade/shared';

// Geometry for straightening a held stroke and for the lasso. All in PDF
// points, on raw stroke samples ([x, y, pressure, ...]).

/** A stroke this long or longer (PDF points) can be straightened. */
export const MIN_LINE_LENGTH = 12;
/** How far, as a fraction of its length, a stroke may wander from the straight line and still snap. */
export const LINE_TOLERANCE = 0.18;
/** Spacing of the samples in a straightened stroke. */
const LINE_STEP = 2;

/** Whether raw samples are close enough to a line from the first to the last to snap. */
export function isRoughlyStraight(points: readonly number[]): boolean {
  const n = points.length;
  if (n < 6) return false;
  const ax = points[0]!, ay = points[1]!, bx = points[n - 3]!, by = points[n - 2]!;
  const len = Math.hypot(bx - ax, by - ay);
  if (len < MIN_LINE_LENGTH) return false;
  let worst = 0;
  for (let i = 0; i < n; i += 3) {
    // Distance from the chord: |cross product| / length.
    const d = Math.abs((bx - ax) * (ay - points[i + 1]!) - (ax - points[i]!) * (by - ay)) / len;
    if (d > worst) worst = d;
  }
  return worst <= Math.max(2, LINE_TOLERANCE * len);
}

/** Evenly spaced samples on the segment, at the stroke's average pressure. */
export function straightLine(ax: number, ay: number, bx: number, by: number, pressure: number): number[] {
  const len = Math.hypot(bx - ax, by - ay);
  const steps = Math.max(1, Math.ceil(len / LINE_STEP));
  const out: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    out.push(...quantizePoint(ax + (bx - ax) * t, ay + (by - ay) * t, pressure));
  }
  return out;
}

export function averagePressure(points: readonly number[]): number {
  let sum = 0;
  for (let i = 2; i < points.length; i += 3) sum += points[i]!;
  return points.length ? sum / (points.length / 3) : 0.5;
}

const round = (v: number) => Math.round(v * 100) / 100;

// ── Lasso ──────────────────────────────────────────────────────────────

/** Even–odd ray casting; `poly` is flat [x, y, x, y, ...]. */
export function pointInPolygon(x: number, y: number, poly: readonly number[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
    const xi = poly[i]!, yi = poly[i + 1]!, xj = poly[j]!, yj = poly[j + 1]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** A stroke is lassoed when at least half its samples are inside the loop. */
export function isLassoed(s: Pick<Stroke, 'points'>, poly: readonly number[]): boolean {
  if (poly.length < 6) return false;
  let inside = 0;
  const n = s.points.length / 3;
  for (let i = 0; i < s.points.length; i += 3) if (pointInPolygon(s.points[i]!, s.points[i + 1]!, poly)) inside++;
  return inside * 2 >= n;
}

export type Box = { x0: number; y0: number; x1: number; y1: number };

/** The box around strokes, padded by half their width. */
export function boundsOf(strokes: Iterable<Pick<Stroke, 'points' | 'width'>>): Box | null {
  let b: Box | null = null;
  for (const s of strokes) {
    const pad = s.width / 2;
    for (let i = 0; i < s.points.length; i += 3) {
      const x = s.points[i]!, y = s.points[i + 1]!;
      if (!b) b = { x0: x - pad, y0: y - pad, x1: x + pad, y1: y + pad };
      else {
        b.x0 = Math.min(b.x0, x - pad);
        b.y0 = Math.min(b.y0, y - pad);
        b.x1 = Math.max(b.x1, x + pad);
        b.y1 = Math.max(b.y1, y + pad);
      }
    }
  }
  return b;
}

/** Shift a stroke's samples. */
export function translated(points: readonly number[], dx: number, dy: number): number[] {
  const out = points.slice();
  for (let i = 0; i < out.length; i += 3) {
    out[i] = round(out[i]! + dx);
    out[i + 1] = round(out[i + 1]! + dy);
  }
  return out;
}
