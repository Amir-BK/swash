/**
 * Keeps the frame rate that the setting 'fpsTarget' asks for, also on a display that refreshes far faster.
 *
 * The browser calls requestAnimationFrame once per refresh of the display and shows a new picture only at a refresh,
 * so a frame can only be drawn at one of those calls: the pacer says at which. Each frame is due one interval
 * (1000 / target ms) after the one before was due, not after it was drawn, so the frames keep the target on average
 * however the refreshes fall, and a late frame does not push all later ones back. A call counts as on time from half
 * a refresh before the frame is due: the calls come at the refreshes, and the nearest one is the right one.
 *
 * Where the display's rate is a multiple of the target (240 or 120 Hz for 60) every frame lasts the same number of
 * refreshes. Otherwise the frames alternate between the two nearest counts (at 144 Hz, 60 frames take two or three
 * refreshes of 6.9 ms in turn), as with any frame cap that does not change the display's own rate. After a stall
 * (a hidden tab, a long frame) the next frame comes at once and the count starts again from there.
 */
const BEATS = 32;

export class FramePacer {
  /** Frames per second to keep; 0 draws at every refresh. */
  target = 60;
  /** When the next frame is due, in the time of requestAnimationFrame (ms). */
  private next = -Infinity;
  private last = -Infinity;
  /** The latest intervals between two calls, of which the shortest is one refresh. */
  private readonly beats = new Float64Array(BEATS);
  private count = 0;

  /** Milliseconds of one refresh as the calls show it; 0 before two calls. */
  get beat(): number {
    let least = Infinity;
    for (let i = 0; i < Math.min(this.count, BEATS); i++) least = Math.min(least, this.beats[i]);
    return Number.isFinite(least) ? least : 0;
  }

  /** Call at every animation frame with its time stamp. True when a frame is to be drawn now. */
  due(now: number): boolean {
    const since = now - this.last;
    this.last = now;
    // Calls far apart (a hidden tab, a stall) say nothing about the display.
    if (since > 0.5 && since < 100) this.beats[this.count++ % BEATS] = since;
    const interval = this.target > 0 ? 1000 / this.target : 0;
    if (interval <= 0) { this.next = now; return true; }
    const half = (this.beat || 4) / 2;
    if (now < this.next - half) return false;
    this.next = now - this.next > interval ? now + interval : this.next + interval;
    return true;
  }

  /** Forgets the schedule: the next call draws. */
  reset(): void { this.next = -Infinity; }
}
