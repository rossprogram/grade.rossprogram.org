/**
 * Measures the pen path per stroke. Two numbers matter:
 *  - input→draw: from the event's timestamp to the end of our drawing calls.
 *    This is the cost of our own code.
 *  - input→frame: from the oldest undrawn sample to the next animation frame,
 *    which approximates when the pixels can reach the screen.
 * Glass-to-glass latency (including the display) needs a high-speed camera.
 */
export class LatencyStats {
  private draw: number[] = [];
  private frame: number[] = [];
  private events = 0;
  private samples = 0;
  private firstTs = 0;
  private lastTs = 0;
  private oldestPending: number | null = null;
  private rafPending = false;
  private recording = false;

  constructor(private readonly out: () => HTMLElement | null) {}

  begin(ts: number) {
    this.draw = [];
    this.frame = [];
    this.events = 0;
    this.samples = 0;
    this.firstTs = ts;
    this.lastTs = ts;
    this.recording = true;
  }

  /** Call after the event's samples have been drawn. */
  record(e: PointerEvent, sampleCount: number, oldestSampleTs: number) {
    if (!this.recording) return;
    const now = performance.now();
    this.events++;
    this.samples += sampleCount;
    this.lastTs = e.timeStamp;
    this.draw.push(now - e.timeStamp);
    if (this.oldestPending === null) this.oldestPending = oldestSampleTs;
    if (!this.rafPending) {
      this.rafPending = true;
      requestAnimationFrame(() => {
        this.rafPending = false;
        if (this.oldestPending !== null && this.recording) this.frame.push(performance.now() - this.oldestPending);
        this.oldestPending = null;
      });
    }
  }

  end() {
    if (!this.recording) return;
    this.recording = false;
    this.oldestPending = null;
    const el = this.out();
    if (!el || this.events === 0) return;
    const secs = (this.lastTs - this.firstTs) / 1000;
    const rate = secs > 0 ? Math.round(this.samples / secs) : 0;
    el.textContent =
      `last stroke: ${this.events} events, ${this.samples} samples (${rate} Hz, ` +
      `${(this.samples / this.events).toFixed(1)}/event)\n` +
      `input→draw   median ${fmt(pct(this.draw, 0.5))}  p95 ${fmt(pct(this.draw, 0.95))}\n` +
      `input→frame  median ${fmt(pct(this.frame, 0.5))}  p95 ${fmt(pct(this.frame, 0.95))}`;
  }
}

function pct(xs: number[], q: number): number {
  if (xs.length === 0) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
}

const fmt = (ms: number) => (Number.isNaN(ms) ? '–' : `${ms.toFixed(1)} ms`);
