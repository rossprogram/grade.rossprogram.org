import { getStroke, type StrokeOptions } from 'perfect-freehand';
import { INK_RGB, type InkTool, type Stroke } from '@grade/shared';

export const THINNING = 0.6;
export const HIGHLIGHTER_ALPHA = 0.3;

export function freehandOptions(tool: InkTool, width: number): StrokeOptions {
  if (tool === 'highlighter') {
    return { size: width, thinning: 0, smoothing: 0.5, streamline: 0.2, simulatePressure: false, last: true };
  }
  return { size: width, thinning: THINNING, smoothing: 0.5, streamline: 0.25, simulatePressure: false, last: true };
}

/**
 * Line width perfect-freehand would give this pressure, so the live
 * (in-progress) stroke and the committed outline look the same.
 */
export function liveWidth(tool: InkTool, width: number, pressure: number): number {
  if (tool === 'highlighter') return width;
  return Math.max(0.3, width * (1 - 2 * THINNING * (0.5 - pressure)));
}

/** Outline a stroke as a filled path in PDF points. */
export function strokePath(s: Pick<Stroke, 'tool' | 'width' | 'points'>): Path2D {
  const input: [number, number, number][] = [];
  for (let i = 0; i < s.points.length; i += 3) input.push([s.points[i]!, s.points[i + 1]!, s.points[i + 2]!]);
  const outline = getStroke(input, freehandOptions(s.tool, s.width));
  const path = new Path2D();
  const n = outline.length;
  if (n < 2) return path;
  const [x0, y0] = outline[0]!;
  path.moveTo(x0, y0);
  for (let i = 0; i < n; i++) {
    const [ax, ay] = outline[i]!;
    const [bx, by] = outline[(i + 1) % n]!;
    path.quadraticCurveTo(ax, ay, (ax + bx) / 2, (ay + by) / 2);
  }
  path.closePath();
  return path;
}

export function fillStroke(ctx: CanvasRenderingContext2D, s: Stroke, path: Path2D) {
  ctx.globalAlpha = s.tool === 'highlighter' ? HIGHLIGHTER_ALPHA : 1;
  ctx.fillStyle = INK_RGB[s.color];
  ctx.fill(path);
  ctx.globalAlpha = 1;
}

/**
 * iOS refuses canvases above ~16.7M pixels and caps total canvas memory, so
 * the device pixel ratio is reduced for very large pages or zooms.
 */
export function canvasRatio(cssWidth: number, cssHeight: number): number {
  const dpr = window.devicePixelRatio || 1;
  const MAX_PIXELS = 12_000_000;
  const area = cssWidth * cssHeight * dpr * dpr;
  return area > MAX_PIXELS ? dpr * Math.sqrt(MAX_PIXELS / area) : dpr;
}

/** Size a canvas for a CSS box; returns the ratio used. Only reallocates on change. */
export function sizeCanvas(canvas: HTMLCanvasElement, cssWidth: number, cssHeight: number): number {
  const ratio = canvasRatio(cssWidth, cssHeight);
  const w = Math.round(cssWidth * ratio);
  const h = Math.round(cssHeight * ratio);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;
  return ratio;
}
