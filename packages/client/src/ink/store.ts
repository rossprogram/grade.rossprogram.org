import * as Y from 'yjs';
import { strokesOf, type Stroke } from '@grade/shared';
import { fillStroke, strokePath } from './render.ts';
import { isLassoed } from './shapes.ts';

/** A page's committed-ink canvas, registered while the page is near the viewport. */
type Surface = { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; scale: number; ratio: number };

type Box = { x0: number; y0: number; x1: number; y1: number };

/** Ids that work outside secure contexts (an iPad on plain http over the LAN). */
export function newId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * Owns the Yjs `strokes` map for one layer and paints it onto page canvases.
 * All painting of committed ink goes through the map observer, so local and
 * remote strokes take the same path (ARCHITECTURE.md §4.5).
 */
export class InkStore {
  readonly strokes: Y.Map<Stroke>;
  readonly undo: Y.UndoManager;
  /** Transaction origin for this client's own edits; undo is scoped to it. */
  readonly origin = { local: true };

  private byPage = new Map<number, Map<string, Stroke>>();
  private paths = new Map<string, Path2D>();
  private boxes = new Map<string, Box>();
  private surfaces = new Map<number, Surface>();
  private listeners = new Set<() => void>();
  /** Strokes left off the page canvas while a selection is dragged (it draws them itself). */
  private hidden = new Set<string>();

  constructor(
    readonly doc: Y.Doc,
    readonly author: string,
  ) {
    this.strokes = strokesOf(doc);
    this.strokes.forEach((s, id) => this.index(id, s));
    this.strokes.observe((ev) => this.onChange(ev));
    // Each pen-down calls stopCapturing(), so one stroke or one eraser drag is one undo step.
    this.undo = new Y.UndoManager(this.strokes, { trackedOrigins: new Set([this.origin]), captureTimeout: 600_000 });
    this.undo.on('stack-item-added', () => this.emit());
    this.undo.on('stack-item-popped', () => this.emit());
  }

  /** Subscribe to undo/redo availability changes. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    for (const fn of this.listeners) fn();
  }

  add(stroke: Stroke) {
    this.doc.transact(() => this.strokes.set(newId(), stroke), this.origin);
  }

  erase(ids: string[]) {
    if (ids.length === 0) return;
    this.doc.transact(() => {
      for (const id of ids) this.strokes.delete(id);
    }, this.origin);
  }

  /** Strokes on `page` inside a lasso loop (flat [x, y, ...] in PDF points). */
  lassoed(page: number, poly: readonly number[]): string[] {
    return [...(this.byPage.get(page) ?? new Map<string, Stroke>()).entries()].filter(([, s]) => isLassoed(s, poly)).map(([id]) => id);
  }

  get(id: string): Stroke | undefined {
    return this.strokes.get(id);
  }

  /**
   * Replace strokes with changed copies (moved, recoloured), in one undo step.
   * Strokes are immutable and every new one is the writer's (the server's
   * rule), so copies are by this person. Returns the copies' ids, in order.
   */
  replace(ids: readonly string[], change: (s: Stroke) => Partial<Pick<Stroke, 'points' | 'color'>>): string[] {
    const out: string[] = [];
    this.undo.stopCapturing();
    this.doc.transact(() => {
      for (const id of ids) {
        const s = this.strokes.get(id);
        if (!s) continue;
        const next = newId();
        this.strokes.delete(id);
        this.strokes.set(next, { ...s, ...change(s), author: this.author });
        out.push(next);
      }
    }, this.origin);
    this.undo.stopCapturing();
    return out;
  }

  setHidden(ids: Iterable<string>) {
    const pages = new Set<number>();
    for (const id of [...this.hidden, ...ids]) {
      const s = this.strokes.get(id);
      if (s) pages.add(s.page);
    }
    this.hidden = new Set(ids);
    for (const p of pages) this.redraw(p);
  }

  clearPage(page: number) {
    this.erase([...(this.byPage.get(page)?.keys() ?? [])]);
  }

  countOnPage(page: number): number {
    return this.byPage.get(page)?.size ?? 0;
  }

  get size(): number {
    return this.strokes.size;
  }

  /** Strokes on `page` passing within `r` points of (x, y). */
  hitTest(page: number, x: number, y: number, r: number): string[] {
    const hits: string[] = [];
    const strokes = this.byPage.get(page);
    if (!strokes) return hits;
    for (const [id, s] of strokes) {
      const b = this.boxes.get(id)!;
      if (x < b.x0 - r || x > b.x1 + r || y < b.y0 - r || y > b.y1 + r) continue;
      const rr = r + s.width / 2;
      const p = s.points;
      if (p.length === 3) {
        if (Math.hypot(p[0]! - x, p[1]! - y) <= rr) hits.push(id);
        continue;
      }
      for (let i = 3; i < p.length; i += 3) {
        if (segDist(x, y, p[i - 3]!, p[i - 2]!, p[i]!, p[i + 1]!) <= rr) {
          hits.push(id);
          break;
        }
      }
    }
    return hits;
  }

  attach(page: number, canvas: HTMLCanvasElement, scale: number, ratio: number) {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    this.surfaces.set(page, { canvas, ctx, scale, ratio });
    this.redraw(page);
  }

  detach(page: number, canvas: HTMLCanvasElement) {
    if (this.surfaces.get(page)?.canvas === canvas) this.surfaces.delete(page);
  }

  /** Full repaint of one page: highlighters underneath, then pens, each in time order. */
  redraw(page: number) {
    const surf = this.surfaces.get(page);
    if (!surf) return;
    const { ctx, canvas } = surf;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    this.setTransform(surf);
    const list = [...(this.byPage.get(page) ?? new Map()).entries()].sort(
      ([, a], [, b]) => rank(a) - rank(b) || a.at - b.at,
    );
    for (const [id, s] of list) if (!this.hidden.has(id)) fillStroke(ctx, s, this.pathFor(id, s));
  }

  private setTransform(surf: Surface) {
    const k = surf.scale * surf.ratio;
    surf.ctx.setTransform(k, 0, 0, k, 0, 0);
  }

  pathFor(id: string, s: Stroke): Path2D {
    let p = this.paths.get(id);
    if (!p) {
      p = strokePath(s);
      this.paths.set(id, p);
    }
    return p;
  }

  private index(id: string, s: Stroke) {
    let m = this.byPage.get(s.page);
    if (!m) this.byPage.set(s.page, (m = new Map()));
    m.set(id, s);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < s.points.length; i += 3) {
      const x = s.points[i]!, y = s.points[i + 1]!;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    const pad = s.width / 2;
    this.boxes.set(id, { x0: x0 - pad, y0: y0 - pad, x1: x1 + pad, y1: y1 + pad });
  }

  private unindex(id: string, s: Stroke) {
    this.byPage.get(s.page)?.delete(id);
    this.paths.delete(id);
    this.boxes.delete(id);
  }

  private onChange(ev: Y.YMapEvent<Stroke>) {
    const dirty = new Set<number>();
    ev.changes.keys.forEach((change, id) => {
      const old = change.oldValue as Stroke | undefined;
      if (old) {
        this.unindex(id, old);
        dirty.add(old.page);
      }
      if (change.action === 'delete') return;
      const s = this.strokes.get(id);
      if (!s) return;
      this.index(id, s);
      const surf = this.surfaces.get(s.page);
      // A new pen stroke is painted on top; anything else needs layer order, so repaint.
      if (change.action === 'add' && s.tool === 'pen' && surf && !dirty.has(s.page)) {
        this.setTransform(surf);
        fillStroke(surf.ctx, s, this.pathFor(id, s));
      } else {
        dirty.add(s.page);
      }
    });
    for (const page of dirty) this.redraw(page);
    this.emit();
  }
}

const rank = (s: Stroke) => (s.tool === 'highlighter' ? 0 : 1);

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
