// Finger and trackpad gestures on the desk (the scrolling area holding the
// pages). One finger scrolls natively; the pen draws (input.ts). Here:
//
//  - Pinch with two fingers, pinch on a trackpad (ctrl+wheel in Chrome and
//    Firefox, gesture events in Safari), or ctrl+scroll zooms around the
//    point under the fingers or pointer. While zooming, the pages are scaled
//    with a CSS transform (instant, a little soft); on release the viewer
//    re-renders at the new scale and keeps that point where it is.
//  - Tap with two fingers to undo, three to redo (as in iPad note apps).

export type ZoomAnchor = {
  /** The page and the point on it (PDF points) that stays put. */
  page: number;
  x: number;
  y: number;
  /** Where on the desk it should end up (CSS px from the desk's top left). */
  deskX: number;
  deskY: number;
};

export type GestureHandlers = {
  scale(): number;
  minScale: number;
  maxScale: number;
  /** Zoom ended: re-render at `scale`, keeping `anchor` in place. */
  onZoom(scale: number, anchor: ZoomAnchor): void;
  onUndo?(): void;
  onRedo?(): void;
};

const TAP_MS = 350;
const TAP_SLOP_PX = 12;
const WHEEL_COMMIT_MS = 180;

type Finger = { x0: number; y0: number; x: number; y: number };
type Pinch = { k: number; anchor: ZoomAnchor; originX: number; originY: number; mid0X: number; mid0Y: number; dist0: number };

export class DeskGestures {
  private fingers = new Map<number, Finger>();
  private seq = { start: 0, max: 0, moved: false, stylus: false };
  private pinch: Pinch | null = null;
  private wheelTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly desk: HTMLElement,
    private readonly pages: HTMLElement,
    private readonly h: GestureHandlers,
  ) {
    desk.addEventListener('touchstart', this.onTouchStart, { passive: false });
    desk.addEventListener('touchmove', this.onTouchMove, { passive: false });
    desk.addEventListener('touchend', this.onTouchEnd);
    desk.addEventListener('touchcancel', this.onTouchCancel);
    desk.addEventListener('wheel', this.onWheel, { passive: false });
    desk.addEventListener('gesturestart', this.onGestureStart as EventListener);
    desk.addEventListener('gesturechange', this.onGestureChange as EventListener);
    desk.addEventListener('gestureend', this.onGestureEnd as EventListener);
  }

  destroy() {
    this.desk.removeEventListener('touchstart', this.onTouchStart);
    this.desk.removeEventListener('touchmove', this.onTouchMove);
    this.desk.removeEventListener('touchend', this.onTouchEnd);
    this.desk.removeEventListener('touchcancel', this.onTouchCancel);
    this.desk.removeEventListener('wheel', this.onWheel);
    this.desk.removeEventListener('gesturestart', this.onGestureStart as EventListener);
    this.desk.removeEventListener('gesturechange', this.onGestureChange as EventListener);
    this.desk.removeEventListener('gestureend', this.onGestureEnd as EventListener);
    if (this.wheelTimer) clearTimeout(this.wheelTimer);
    this.clearPreview();
  }

  /** The viewer calls this once it has re-rendered at the new scale. */
  clearPreview() {
    this.pages.style.transform = '';
    this.pages.style.transformOrigin = '';
    this.pages.style.willChange = '';
  }

  // ── Zoom preview ─────────────────────────────────────────────────────

  private begin(clientX: number, clientY: number): Pinch | null {
    const anchor = this.anchorAt(clientX, clientY);
    if (!anchor) return null;
    const r = this.pages.getBoundingClientRect();
    this.pages.style.willChange = 'transform';
    return { k: 1, anchor, originX: clientX - r.left, originY: clientY - r.top, mid0X: clientX, mid0Y: clientY, dist0: 0 };
  }

  private preview(p: Pinch, k: number, midX: number, midY: number) {
    const s = this.h.scale();
    p.k = Math.min(this.h.maxScale / s, Math.max(this.h.minScale / s, k));
    const dx = midX - p.mid0X;
    const dy = midY - p.mid0Y;
    this.pages.style.transformOrigin = `${p.originX}px ${p.originY}px`;
    this.pages.style.transform = `translate(${dx}px, ${dy}px) scale(${p.k})`;
    const d = this.desk.getBoundingClientRect();
    p.anchor.deskX = midX - d.left;
    p.anchor.deskY = midY - d.top;
  }

  private finish(p: Pinch) {
    const s = this.h.scale();
    const next = s * p.k;
    if (Math.abs(p.k - 1) < 0.01) {
      // No real zoom (a two-finger pan or a tap): undo the preview and keep the scroll as moved.
      const dx = p.anchor.deskX - (p.mid0X - this.desk.getBoundingClientRect().left);
      const dy = p.anchor.deskY - (p.mid0Y - this.desk.getBoundingClientRect().top);
      this.clearPreview();
      this.desk.scrollLeft -= dx;
      this.desk.scrollTop -= dy;
      return;
    }
    this.h.onZoom(next, p.anchor);
  }

  /** The page under a point and the point on it, in PDF points. */
  private anchorAt(clientX: number, clientY: number): ZoomAnchor | null {
    const pages = [...this.desk.querySelectorAll<HTMLElement>('[data-page]')];
    if (pages.length === 0) return null;
    let best = pages[0]!;
    let bestDist = Infinity;
    for (const el of pages) {
      const r = el.getBoundingClientRect();
      const dist = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
      if (dist < bestDist) {
        best = el;
        bestDist = dist;
      }
    }
    const r = best.getBoundingClientRect();
    const k = Number(best.dataset.scale) || 1;
    const d = this.desk.getBoundingClientRect();
    return { page: Number(best.dataset.page), x: (clientX - r.left) / k, y: (clientY - r.top) / k, deskX: clientX - d.left, deskY: clientY - d.top };
  }

  // ── Touch: pinch and multi-finger taps ───────────────────────────────

  private onTouchStart = (e: TouchEvent) => {
    if (this.fingers.size === 0) this.seq = { start: e.timeStamp, max: 0, moved: false, stylus: false };
    for (const t of Array.from(e.changedTouches)) {
      if (isStylus(t)) {
        this.seq.stylus = true;
        continue;
      }
      this.fingers.set(t.identifier, { x0: t.clientX, y0: t.clientY, x: t.clientX, y: t.clientY });
    }
    this.seq.max = Math.max(this.seq.max, this.fingers.size);
    if (this.fingers.size === 2 && !this.pinch) {
      const [a, b] = [...this.fingers.values()] as [Finger, Finger];
      const p = this.begin((a.x + b.x) / 2, (a.y + b.y) / 2);
      if (p) {
        p.dist0 = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        this.pinch = p;
      }
    }
  };

  private onTouchMove = (e: TouchEvent) => {
    for (const t of Array.from(e.changedTouches)) {
      const f = this.fingers.get(t.identifier);
      if (!f) continue;
      f.x = t.clientX;
      f.y = t.clientY;
      if (Math.hypot(f.x - f.x0, f.y - f.y0) > TAP_SLOP_PX) this.seq.moved = true;
    }
    const p = this.pinch;
    if (!p || this.fingers.size < 2) return;
    if (e.cancelable) e.preventDefault(); // two fingers: ours, not the browser's scroll
    const [a, b] = [...this.fingers.values()] as [Finger, Finger];
    this.preview(p, Math.hypot(a.x - b.x, a.y - b.y) / p.dist0, (a.x + b.x) / 2, (a.y + b.y) / 2);
  };

  private onTouchEnd = (e: TouchEvent) => {
    for (const t of Array.from(e.changedTouches)) this.fingers.delete(t.identifier);
    if (this.pinch && this.fingers.size < 2) {
      const p = this.pinch;
      this.pinch = null;
      this.finish(p);
    }
    if (this.fingers.size > 0) return;
    const s = this.seq;
    if (s.moved || s.stylus || e.timeStamp - s.start > TAP_MS) return;
    if (s.max === 2) this.h.onUndo?.();
    else if (s.max === 3) this.h.onRedo?.();
  };

  private onTouchCancel = (e: TouchEvent) => {
    for (const t of Array.from(e.changedTouches)) this.fingers.delete(t.identifier);
    this.seq.moved = true; // never a tap
    if (this.pinch && this.fingers.size < 2) {
      this.pinch = null;
      this.clearPreview();
    }
  };

  // ── Trackpads and wheels ─────────────────────────────────────────────

  private onWheel = (e: WheelEvent) => {
    // Trackpad pinch arrives as ctrl+wheel in Chrome, Edge and Firefox; ctrl/⌘+wheel zooms too.
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    this.pinch ??= this.begin(e.clientX, e.clientY);
    const p = this.pinch;
    if (!p) return;
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    this.preview(p, p.k * Math.exp(-dy * 0.01), p.mid0X, p.mid0Y);
    if (this.wheelTimer) clearTimeout(this.wheelTimer);
    this.wheelTimer = setTimeout(() => {
      this.wheelTimer = null;
      const done = this.pinch;
      this.pinch = null;
      if (done) this.finish(done);
    }, WHEEL_COMMIT_MS);
  };

  // Safari (macOS trackpads; on iOS these duplicate the touch events, which win).
  private onGestureStart = (e: GestureEvent) => {
    e.preventDefault(); // never zoom the whole page
    if (this.fingers.size > 0 || this.pinch) return;
    this.pinch = this.begin(e.clientX, e.clientY);
    if (this.pinch) this.pinch.dist0 = -1; // marks a Safari gesture
  };

  private onGestureChange = (e: GestureEvent) => {
    e.preventDefault();
    const p = this.pinch;
    if (!p || p.dist0 !== -1) return;
    this.preview(p, e.scale, p.mid0X, p.mid0Y);
  };

  private onGestureEnd = (e: GestureEvent) => {
    e.preventDefault();
    const p = this.pinch;
    if (!p || p.dist0 !== -1) return;
    this.pinch = null;
    this.finish(p);
  };
}

/** Safari's non-standard gesture events (pinch and rotate). */
type GestureEvent = UIEvent & { scale: number; clientX: number; clientY: number };

const isStylus = (t: Touch) => (t as Touch & { touchType?: string }).touchType === 'stylus';
