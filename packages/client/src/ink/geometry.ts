import type { InkTool } from '@grade/shared';

// Stroke geometry shared by the live (in-progress) path and the committed
// path, so a stroke never changes shape at pen-up.
//
// A variable-width round stroke is the union of one disc per sample, joined
// by the quadrilateral tangent to each neighbouring pair of discs. That has no
// notches at width changes or sharp turns, and it grows by one disc and one
// quad per sample, so the live path can draw it incrementally.
//
// Smoothing is applied at render time from the stored raw samples; the stored
// points stay faithful to the pen.

/** How much pressure thins a pen stroke: 0 = constant width. */
export const THINNING = 0.6;
/** Fraction of the way each smoothed point moves toward the new raw sample (1 = no smoothing). */
export const POSITION_FOLLOW = 0.55;
/** Same for pressure, which is noisier than position. */
export const PRESSURE_FOLLOW = 0.35;

export type Sample = { x: number; y: number; r: number };

export function radiusFor(tool: InkTool, width: number, pressure: number): number {
  if (tool === 'highlighter') return width / 2;
  return Math.max(0.15, (width / 2) * (1 - 2 * THINNING * (0.5 - pressure)));
}

/** Causal smoothing filter: each output depends only on earlier samples. */
export class Smoother {
  private x = 0;
  private y = 0;
  private p = 0;
  private started = false;

  constructor(
    private readonly tool: InkTool,
    private readonly width: number,
  ) {}

  push(x: number, y: number, p: number): Sample {
    if (!this.started) {
      this.started = true;
      this.x = x;
      this.y = y;
      this.p = p;
    } else {
      this.x += (x - this.x) * POSITION_FOLLOW;
      this.y += (y - this.y) * POSITION_FOLLOW;
      this.p += (p - this.p) * PRESSURE_FOLLOW;
    }
    return { x: this.x, y: this.y, r: radiusFor(this.tool, this.width, this.p) };
  }
}

/**
 * Append the disc at `b`, and the tangent hull joining it to `a`, to a path.
 * Every sub-path is wound the same way, so a single fill with the nonzero
 * rule paints the union exactly once (which keeps highlighter alpha even).
 */
export function addCapsule(path: CanvasPath, a: Sample | null, b: Sample) {
  path.moveTo(b.x + b.r, b.y);
  path.arc(b.x, b.y, b.r, 0, Math.PI * 2);
  path.closePath();
  if (!a) return;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = Math.hypot(dx, dy);
  if (d <= Math.abs(a.r - b.r) + 1e-9) return; // one disc contains the other
  const theta = Math.atan2(dy, dx);
  const phi = Math.acos((a.r - b.r) / d);
  const c1 = Math.cos(theta + phi), s1 = Math.sin(theta + phi);
  const c2 = Math.cos(theta - phi), s2 = Math.sin(theta - phi);
  const q: [number, number][] = [
    [a.x + a.r * c1, a.y + a.r * s1],
    [b.x + b.r * c1, b.y + b.r * s1],
    [b.x + b.r * c2, b.y + b.r * s2],
    [a.x + a.r * c2, a.y + a.r * s2],
  ];
  // Match the discs' winding (positive shoelace area, as arc(0 → 2π) has).
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const [x0, y0] = q[i]!;
    const [x1, y1] = q[(i + 1) % 4]!;
    area += x0 * y1 - x1 * y0;
  }
  if (area < 0) q.reverse();
  path.moveTo(q[0]![0], q[0]![1]);
  for (let i = 1; i < 4; i++) path.lineTo(q[i]![0], q[i]![1]);
  path.closePath();
}

/**
 * Where the stroke ends: the smoothed curve lags the pen slightly, so the
 * stroke is closed at the raw last sample. The live path draws this same
 * segment every event, so the final frame of a stroke equals its commit.
 */
export function tailSample(last: Sample, rawX: number, rawY: number): Sample | null {
  if (Math.abs(rawX - last.x) < 1e-6 && Math.abs(rawY - last.y) < 1e-6) return null;
  return { x: rawX, y: rawY, r: last.r };
}

/** The committed outline of a stroke, from its stored raw points. */
export function strokePath(s: { tool: InkTool; width: number; points: number[] }): Path2D {
  const path = new Path2D();
  const sm = new Smoother(s.tool, s.width);
  const pts = s.points;
  let prev: Sample | null = null;
  for (let i = 0; i < pts.length; i += 3) {
    const cur = sm.push(pts[i]!, pts[i + 1]!, pts[i + 2]!);
    addCapsule(path, prev, cur);
    prev = cur;
  }
  if (prev) {
    const tail = tailSample(prev, pts[pts.length - 3]!, pts[pts.length - 2]!);
    if (tail) addCapsule(path, prev, tail);
  }
  return path;
}
