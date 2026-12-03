import { INK_RGB, MAX_STROKE_POINTS, quantizePoint, type InkTool, type PenColor } from '@grade/shared';
import { addCapsule, Smoother, tailSample, type Sample } from './geometry.ts';
import { HIGHLIGHTER_ALPHA, sizeCanvas, strokePath } from './render.ts';
import { averagePressure, isRoughlyStraight, straightLine } from './shapes.ts';
import type { LatencyStats } from './stats.ts';
import type { InkStore } from './store.ts';

/** 'pin' places a pinned note; the viewer handles it as a tap, not ink. 'lasso' selects strokes. */
export type Tool = InkTool | 'eraser' | 'pin' | 'lasso';
export type Size = 0 | 1 | 2;

export const WIDTHS: Record<InkTool, [number, number, number]> = {
  pen: [1.2, 2, 3.5],
  highlighter: [8, 12, 18],
};

export type InkSettings = {
  tool: Tool;
  color: PenColor;
  size: Size;
  /** Let a mouse draw, for desktop testing. Touch never draws: fingers scroll. */
  mouseDraws: boolean;
};

/** Eraser reach in CSS pixels, independent of zoom. */
const ERASER_RADIUS_PX = 8;
/** Holding the pen this still (CSS px) for this long straightens a roughly straight stroke. */
const HOLD_SLOP_PX = 4;
export const HOLD_MS = 450;

type Active = {
  pointerId: number;
  page: number;
  rect: DOMRect;
  scale: number;
  eraser: boolean;
  /** Drawing a lasso loop: `points` holds [x, y, ...] of the loop. */
  lasso: boolean;
  tool: InkTool;
  color: PenColor;
  width: number;
  points: number[];
  /** Same smoothing the committed path applies, so live and committed geometry are identical. */
  smoother: Smoother;
  /** Last smoothed sample drawn on the live canvas. */
  last: Sample | null;
  /** Where the pen last came to rest, and the timer that straightens the stroke if it stays. */
  hold: { x: number; y: number; timer: ReturnType<typeof setTimeout> } | null;
  /** Once straightened: the line's start and pressure; the pen now moves its end. */
  straight: { x: number; y: number; p: number } | null;
};

/**
 * The pen path (ARCHITECTURE.md §4.5). Listens on the scroll container and
 * draws the in-progress stroke straight from coalesced pointer events onto a
 * scratch canvas. Nothing touches React or Yjs until pen-up.
 */
export class InkInput {
  /** A lasso loop closed on a page around these strokes (possibly none). */
  onLasso: ((page: number, ids: string[]) => void) | null = null;

  private _settings: InkSettings = { tool: 'pen', color: 'purple', size: 1, mouseDraws: true };
  get settings(): InkSettings {
    return this._settings;
  }
  set settings(s: InkSettings) {
    this._settings = s;
    if (s.tool !== 'eraser' && !this.active?.eraser) this.hideRing();
  }
  /** Shows the eraser's reach: under a hovering pen or mouse, and while erasing. */
  private ring = eraserRing();

  private live = overlayCanvas();
  private predict = overlayCanvas();
  private liveCtx = this.live.getContext('2d', { desynchronized: true })!;
  private predictCtx = this.predict.getContext('2d', { desynchronized: true })!;
  private active: Active | null = null;

  constructor(
    private readonly root: HTMLElement,
    private readonly store: InkStore,
    private readonly stats: LatencyStats,
  ) {
    root.addEventListener('pointerdown', this.onDown);
    root.addEventListener('pointermove', this.onMove);
    root.addEventListener('pointerup', this.onUp);
    root.addEventListener('pointercancel', this.onUp);
    // iPadOS: stop the Pencil from scrolling or starting a selection. Fingers still scroll.
    root.addEventListener('touchstart', this.onTouch, { passive: false });
    root.addEventListener('touchmove', this.onTouch, { passive: false });
    root.addEventListener('contextmenu', this.onContextMenu);
    root.addEventListener('pointerleave', this.onLeave);
  }

  destroy() {
    this.root.removeEventListener('pointerdown', this.onDown);
    this.root.removeEventListener('pointermove', this.onMove);
    this.root.removeEventListener('pointerup', this.onUp);
    this.root.removeEventListener('pointercancel', this.onUp);
    this.root.removeEventListener('touchstart', this.onTouch);
    this.root.removeEventListener('touchmove', this.onTouch);
    this.root.removeEventListener('contextmenu', this.onContextMenu);
    this.root.removeEventListener('pointerleave', this.onLeave);
    this.ring.remove();
    this.live.remove();
    this.predict.remove();
  }

  private onTouch = (e: TouchEvent) => {
    for (const t of Array.from(e.changedTouches)) {
      if ((t as Touch & { touchType?: string }).touchType === 'stylus') {
        e.preventDefault();
        return;
      }
    }
  };

  private onContextMenu = (e: Event) => {
    if ((e.target as Element).closest('[data-page]')) e.preventDefault();
  };

  private onDown = (e: PointerEvent) => {
    if (this.active) return;
    const barrelEraser = e.button === 5 || (e.buttons & 32) !== 0;
    if (this.settings.tool === 'pin' && !barrelEraser) return;
    if ((e.target as Element).closest('.lasso-box, .lasso-bar')) return; // the selection handles itself
    const drawsHere =
      e.pointerType === 'pen' || (e.pointerType === 'mouse' && this.settings.mouseDraws && e.button === 0);
    if (!drawsHere && !barrelEraser) return;
    const el = (e.target as Element).closest<HTMLElement>('[data-page]');
    if (!el) return;
    e.preventDefault();
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // Not an active pointer (e.g. synthetic events); drawing works without capture.
    }

    const { tool: setTool, color, size } = this.settings;
    const eraser = setTool === 'eraser' || barrelEraser;
    const lasso = setTool === 'lasso' && !eraser;
    const tool: InkTool = setTool === 'highlighter' ? 'highlighter' : 'pen';
    const rect = el.getBoundingClientRect();
    const scale = Number(el.dataset.scale); // CSS px per PDF point, as the page canvas uses
    this.active = {
      pointerId: e.pointerId,
      page: Number(el.dataset.page),
      rect,
      scale,
      eraser,
      lasso,
      tool,
      color,
      width: WIDTHS[tool][size],
      points: [],
      smoother: new Smoother(tool, WIDTHS[tool][size]),
      last: null,
      hold: null,
      straight: null,
    };
    this.store.undo.stopCapturing();
    this.stats.begin(e.timeStamp);
    if (eraser) this.placeRing(e, true);
    else this.hideRing();

    if (!eraser) {
      for (const [c, ctx] of [[this.live, this.liveCtx], [this.predict, this.predictCtx]] as const) {
        if (c.parentElement !== el) el.appendChild(c);
        const ratio = sizeCanvas(c, rect.width, rect.height);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, c.width, c.height);
        const k = scale * ratio;
        ctx.setTransform(k, 0, 0, k, 0, 0);
        ctx.fillStyle = INK_RGB[color];
        // Highlighter is drawn opaque and faded by the canvas, so overlapping capsules don't darken.
        c.style.opacity = tool === 'highlighter' && !lasso ? String(HIGHLIGHTER_ALPHA) : '1';
      }
    }
    this.samples([e]);
    this.stats.record(e, 1, e.timeStamp);
  };

  private onLeave = () => this.hideRing();

  /** Place the eraser ring at a pointer over a page, or hide it. */
  private placeRing(e: PointerEvent, show: boolean) {
    const el = show ? (e.target as Element).closest<HTMLElement>('[data-page]') : null;
    if (!el) return this.hideRing();
    if (this.ring.parentElement !== el) el.appendChild(this.ring);
    const r = el.getBoundingClientRect();
    this.ring.style.transform = `translate(${e.clientX - r.left - ERASER_RADIUS_PX}px, ${e.clientY - r.top - ERASER_RADIUS_PX}px)`;
    this.ring.hidden = false;
  }

  private hideRing() {
    this.ring.hidden = true;
  }

  private onMove = (e: PointerEvent) => {
    const a = this.active;
    if (!a) {
      // Hovering (an Apple Pencil over newer iPads, or a mouse).
      const pointer = e.pointerType === 'pen' || (e.pointerType === 'mouse' && this.settings.mouseDraws);
      this.placeRing(e, pointer && this.settings.tool === 'eraser');
      return;
    }
    if (e.pointerId !== a.pointerId) return;
    if (a.eraser) this.placeRing(e, true);
    let evs = e.getCoalescedEvents?.() ?? [];
    if (evs.length === 0) evs = [e];
    this.samples(evs);
    if (!a.eraser && !a.lasso) {
      if (!a.straight) this.drawLeadingEdge(e);
      this.watchHold(a, e);
    }
    this.stats.record(e, evs.length, evs[0]!.timeStamp);
  };

  private onUp = (e: PointerEvent) => {
    const a = this.active;
    if (!a || e.pointerId !== a.pointerId) return;
    if (a.hold) clearTimeout(a.hold.timer);
    if (a.lasso) this.onLasso?.(a.page, this.store.lassoed(a.page, a.points));
    else if (!a.eraser) this.commit();
    // A pen that can't hover gives no more positions after lifting, so its ring goes.
    if (e.pointerType !== 'mouse') this.hideRing();
    this.clearOverlays();
    this.stats.end();
    this.active = null;
  };

  private samples(evs: PointerEvent[]) {
    const a = this.active!;
    for (const ev of evs) {
      const x = (ev.clientX - a.rect.left) / a.scale;
      const y = (ev.clientY - a.rect.top) / a.scale;
      if (a.eraser) {
        this.store.erase(this.store.hitTest(a.page, x, y, ERASER_RADIUS_PX / a.scale));
        continue;
      }
      if (a.lasso) {
        a.points.push(x, y);
        this.drawLasso(a);
        continue;
      }
      if (a.straight) {
        // Straightened: the pen moves the line's end, and it stays straight.
        a.points = straightLine(a.straight.x, a.straight.y, x, y, a.straight.p);
        this.drawWhole(a);
        continue;
      }
      // Mice report 0.5 while pressed; pens report real pressure, but can report 0 on touchdown.
      const pressure = ev.pointerType === 'pen' ? Math.max(0.05, ev.pressure) : 0.5;
      const q = quantizePoint(x, y, pressure);
      const n = a.points.length;
      if (n >= 3 && a.points[n - 3] === q[0] && a.points[n - 2] === q[1]) continue; // no movement
      if (n / 3 >= MAX_STROKE_POINTS) {
        // Very long stroke: commit it and continue as a new one from the same point.
        const tail = a.points.slice(-3);
        this.commit();
        a.points = [];
        a.smoother = new Smoother(a.tool, a.width);
        a.last = null;
        this.addSample(a, tail[0]!, tail[1]!, tail[2]!);
      }
      this.addSample(a, q[0], q[1], q[2]);
    }
  }

  /**
   * Hold to straighten (as in Apple Notes): when the pen rests for HOLD_MS
   * and the stroke so far is roughly a line, it becomes one.
   */
  private watchHold(a: Active, e: PointerEvent) {
    if (a.straight) return;
    if (a.hold && Math.hypot(e.clientX - a.hold.x, e.clientY - a.hold.y) <= HOLD_SLOP_PX) return;
    if (a.hold) clearTimeout(a.hold.timer);
    a.hold = { x: e.clientX, y: e.clientY, timer: setTimeout(() => this.straighten(a), HOLD_MS) };
  }

  private straighten(a: Active) {
    if (this.active !== a || a.straight || !isRoughlyStraight(a.points)) return;
    const n = a.points.length;
    const p = averagePressure(a.points);
    a.straight = { x: a.points[0]!, y: a.points[1]!, p };
    a.points = straightLine(a.points[0]!, a.points[1]!, a.points[n - 3]!, a.points[n - 2]!, p);
    this.drawWhole(a);
  }

  /** Redraw the whole in-progress stroke (once straightened, it changes as a whole). */
  private drawWhole(a: Active) {
    for (const [c, ctx] of [[this.live, this.liveCtx], [this.predict, this.predictCtx]] as const) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.restore();
    }
    this.liveCtx.fill(strokePath({ tool: a.tool, width: a.width, points: a.points }));
  }

  /** The lasso loop so far, dashed, closing back to its start. */
  private drawLasso(a: Active) {
    const ctx = this.liveCtx;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.live.width, this.live.height);
    ctx.restore();
    const p = a.points;
    if (p.length < 4) return;
    ctx.beginPath();
    ctx.moveTo(p[0]!, p[1]!);
    for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i]!, p[i + 1]!);
    ctx.closePath();
    ctx.lineWidth = 1.5 / a.scale;
    ctx.setLineDash([5 / a.scale, 4 / a.scale]);
    ctx.strokeStyle = INK_RGB.black;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /** Record a raw sample and draw its capsule on the live canvas. */
  private addSample(a: Active, x: number, y: number, p: number) {
    a.points.push(x, y, p);
    const cur = a.smoother.push(x, y, p);
    const ctx = this.liveCtx;
    ctx.beginPath();
    addCapsule(ctx, a.last, cur);
    ctx.fill();
    a.last = cur;
  }

  /**
   * Redrawn every event: the short tail from the smoothed curve to the pen's
   * raw position (the same tail the committed stroke ends with), then the
   * browser's predicted samples ahead of the pen.
   */
  private drawLeadingEdge(e: PointerEvent) {
    const a = this.active!;
    const ctx = this.predictCtx;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.predict.width, this.predict.height);
    ctx.restore();
    const n = a.points.length;
    if (!a.last || n < 3) return;
    ctx.beginPath();
    let prev = a.last;
    const tail = tailSample(prev, a.points[n - 3]!, a.points[n - 2]!);
    if (tail) {
      addCapsule(ctx, prev, tail);
      prev = tail;
    }
    for (const ev of e.getPredictedEvents?.() ?? []) {
      const next = { x: (ev.clientX - a.rect.left) / a.scale, y: (ev.clientY - a.rect.top) / a.scale, r: prev.r };
      addCapsule(ctx, prev, next);
      prev = next;
    }
    ctx.fill();
  }

  private commit() {
    const a = this.active!;
    if (a.points.length === 0) return;
    this.store.add({
      page: a.page,
      tool: a.tool,
      color: a.color,
      width: a.width,
      points: a.points,
      author: this.store.author,
      at: Date.now(),
    });
  }

  private clearOverlays() {
    for (const [c, ctx] of [[this.live, this.liveCtx], [this.predict, this.predictCtx]] as const) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, c.width, c.height);
      ctx.restore();
    }
  }
}

function eraserRing(): HTMLDivElement {
  const d = document.createElement('div');
  d.className = 'eraser-ring';
  d.hidden = true;
  d.style.width = d.style.height = `${2 * ERASER_RADIUS_PX}px`;
  d.setAttribute('aria-hidden', 'true');
  return d;
}

function overlayCanvas(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.className = 'ink-overlay';
  return c;
}
