import { INK_RGB, type Stroke } from '@grade/shared';

export { strokePath } from './geometry.ts';

export const HIGHLIGHTER_ALPHA = 0.3;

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
