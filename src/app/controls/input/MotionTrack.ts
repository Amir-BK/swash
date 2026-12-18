/**
 * Hand movement on a time axis. Events arrive in uneven bundles: a 125 Hz mouse
 * on a 60 Hz display delivers two events for one frame and three for the next.
 * Reading the path at evenly spaced times turns a steady hand into a steady
 * camera without the lag of a filter.
 */
const SIZE = 64;
/** A pause longer than this is a rest, not a slow movement. Milliseconds. */
const REST = 24;

export class MotionTrack {
  /** Time of the last movement in milliseconds. */
  lastMove = -Infinity;
  private readonly t = new Float64Array(SIZE);
  private readonly x = new Float64Array(SIZE);
  private readonly y = new Float64Array(SIZE);
  private count = 0;
  private readX = 0;
  private readY = 0;
  /** Smoothed spacing of the events. */
  private gap = 4;
  /**
   * How much newer than the frame time the latest events are at best; learned, because
   * browsers differ. The maximum over two blocks of frames ignores the beat between mouse and display.
   */
  private lead = -2;
  private best = -Infinity;
  private former = -Infinity;
  private frames = 0;
  private seen = -Infinity;

  push(time: number, dx: number, dy: number): void {
    if (!dx && !dy) return;
    const last = this.count - 1;
    const i = last & (SIZE - 1);
    const sinceLast = last >= 0 ? time - this.t[i] : Infinity;
    if (sinceLast > 0 && sinceLast < REST) this.gap += 0.15 * (sinceLast - this.gap);
    const x = (last >= 0 ? this.x[i] : 0) + dx;
    const y = (last >= 0 ? this.y[i] : 0) + dy;
    this.lastMove = time;
    if (sinceLast < 0.4) { this.x[i] = x; this.y[i] = y; return; }
    const n = this.count++ & (SIZE - 1);
    this.t[n] = time;
    this.x[n] = x;
    this.y[n] = y;
  }

  /** Movement that became due by `time`, each bit of it handed out once. */
  take(time: number, out: { x: number; y: number }): void {
    const { count } = this;
    out.x = out.y = 0;
    if (!count) return;
    if (this.lastMove > this.seen) {
      this.seen = this.lastMove;
      this.best = Math.max(this.best, Math.min(8, Math.max(-12, this.lastMove - time)));
      const goal = Math.max(this.best, this.former);
      this.lead += (goal - this.lead) * (goal > this.lead ? 1 : 0.05);
      if (++this.frames >= 30) { this.frames = 0; this.former = this.best; this.best = -Infinity; }
    }
    // Reading one event interval back keeps two events around the reading time.
    const at = time + this.lead - Math.min(7, Math.max(0, this.gap - 1));
    let b = -1;
    for (let k = count - 1; k >= Math.max(0, count - SIZE); k--) {
      if (this.t[k & (SIZE - 1)] <= at) break;
      b = k;
    }
    let x: number, y: number;
    if (b < 0) {
      const n = (count - 1) & (SIZE - 1);
      x = this.x[n]; y = this.y[n];
    } else {
      const i = b & (SIZE - 1);
      const hasPrevious = b > 0 && b > count - SIZE;
      const p = (b - 1) & (SIZE - 1);
      const px = hasPrevious ? this.x[p] : 0;
      const py = hasPrevious ? this.y[p] : 0;
      const from = Math.max(hasPrevious ? this.t[p] : -Infinity, this.t[i] - Math.max(this.gap, 8));
      const u = Math.min(1, Math.max(0, (at - from) / Math.max(this.t[i] - from, 1e-3)));
      x = px + (this.x[i] - px) * u;
      y = py + (this.y[i] - py) * u;
    }
    out.x = x - this.readX;
    out.y = y - this.readY;
    this.readX = x;
    this.readY = y;
  }

  /** Everything that is left, for the moment the button goes up. */
  rest(out: { x: number; y: number }): void {
    out.x = out.y = 0;
    if (!this.count) return;
    const n = (this.count - 1) & (SIZE - 1);
    out.x = this.x[n] - this.readX;
    out.y = this.y[n] - this.readY;
    this.readX = this.x[n];
    this.readY = this.y[n];
  }

  /** Pixels per second at `time`, 0 when the hand has come to rest. Feeds the glide after a release. */
  speed(time: number, out: { x: number; y: number }, window = 60): void {
    out.x = out.y = 0;
    const { count } = this;
    if (count < 2 || time - this.lastMove > 40) return;
    const n = (count - 1) & (SIZE - 1);
    let k = count - 1;
    while (k > 0 && k > count - SIZE && this.t[k & (SIZE - 1)] > time - window) k--;
    const i = k & (SIZE - 1);
    const span = Math.max(this.t[n] - Math.max(this.t[i], time - window - REST), 12) / 1000;
    out.x = (this.x[n] - this.x[i]) / span;
    out.y = (this.y[n] - this.y[i]) / span;
  }

  reset(): void {
    this.count = 0;
    this.readX = this.readY = 0;
    this.lastMove = this.seen = -Infinity;
  }
}
