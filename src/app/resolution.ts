/**
 * Holds a frame rate by changing the internal resolution in a few coarse steps, calmly.
 *
 * The frames are judged in windows of at least WINDOW_FRAMES frames and WINDOW_MS milliseconds, by medians, so a
 * single long frame (a capture elsewhere, a garbage collection) moves nothing; a frame longer than HITCH_MS (a tab
 * switch, a stall) is not counted at all. GPU times come raw, one per frame as its timestamps arrive (measure()), not
 * smoothed: a frame whose timestamps another program inflated stays one sample among the window's and cannot leak
 * into the frames after it.
 *
 *   - Budget: 1000 / target ms, 60 fps unless the setting 'fpsTarget' says otherwise. A target above what the display
 *     shows counts as the display's rate; 0 follows the display.
 *   - Load: the window's median GPU time over the budget. Without GPU timestamps the frame intervals tell only whether
 *     frames are late.
 *   - Down: one step after two overloaded windows in a row (load above DROP_AT, or frames late while the GPU is busy);
 *     if the window after a step is still overloaded, the next step follows at once.
 *   - Up: one step once the load predicted for the next step up stays below CLIMB_BELOW for `patience` windows (two).
 *     The picture's cost grows with its pixels, so the prediction is load * (next / current)^2; work that does not
 *     scale with them makes the real load lower still, so a step up cannot tip into a step down. When a step down
 *     follows soon after a step up anyway, because the load changes with the view, the patience doubles (up to 16
 *     windows), and every step up that holds halves it again: the picture does not pump.
 *   - Steps: each keeps 3/4 of the pixels, down to `floor`: 1, 0.866, 0.75 by default.
 *   - The display's rate: learned from windows in which a frame came with every refresh. Their intervals are even (the
 *     middle half within 10 % of the median), and neither the GPU nor the main thread was busy for half the median,
 *     unless that half would be a refresh faster than 360 Hz: a frame that needs a little more than one refresh takes
 *     two, and a window of such frames is just as even. The median of such a window, snapped to a common rate within
 *     3 %, is a pace; the display's period is the shortest of the last eight paces. Until one is known the display
 *     counts as 60 Hz. Without timestamps the GPU's share is unknown, so only paces at least as fast as the target's
 *     are taken (60 fps for the display's), which cannot make the budget too lax.
 *   - The frame cap (pacer.ts): while it holds frames back, their intervals show the cap and teach nothing about the
 *     display; the refreshes in between, at which nothing was drawn (refreshed()), show it instead. Such a window is
 *     judged by its mean interval, since a cap that the display's rate does not divide alternates between two.
 *
 * Without GPU timestamps the governor has to try:
 *   - A step up is a trial after `patience` windows with frames on time (six to begin with). A late window after it
 *     undoes it at once (the step below was known to hold), and the patience doubles, up to PATIENCE_MOST_BLIND
 *     windows (two minutes): under a load that one step just meets, the trials grow rare instead of pumping.
 *   - A descent has to pay: if the frames are still late at the lowest step and come no faster than before the
 *     descent (NO_GAIN), the pixels are not what holds them up (the main thread is, or a frame cap). The governor goes
 *     back to the step it came from and does not descend again while the frames keep that pace, for BLOCK windows
 *     (two minutes or more) at first and twice as many after each descent that did not pay.
 */
/** A window: at least this many frames and this long. */
const WINDOW_FRAMES = 24;
const WINDOW_MS = 500;
/** Longer frames are hitches and do not count. */
const HITCH_MS = 250;
/** Load above which a window counts as overloaded. */
const DROP_AT = 0.9;
/** Predicted load at the next step up below which there is room for it. */
const CLIMB_BELOW = 0.8;
/** Frames count as late when the median interval exceeds the budget by this factor. */
const LATE = 1.25;
/** Late frames count as overload only with the GPU at least this busy; below it they wait for the main thread. */
const LATE_LOAD = 0.75;
/** Share of the pixels kept by each step down. */
const PIXELS_PER_STEP = 0.75;
/** Windows of room before a step up, with and without GPU timestamps, and the most of each. */
const PATIENCE = 2;
const PATIENCE_BLIND = 6;
const PATIENCE_MOST = 16;
const PATIENCE_MOST_BLIND = 240;
/** A step down within this many windows after a step up counts against the step up; after that it has held. */
const REGRET = 8;
/** Without timestamps: a descent after which the frames come at more than this share of the interval before it did not pay. */
const NO_GAIN = 0.85;
/** Windows for which a descent that did not pay blocks the next one at the same pace, at first and at most. */
const BLOCK = 240;
const BLOCK_MOST = 1920;
/** Common display rates in Hz; a pace within 3 % of one counts as that rate. */
const RATES = [24, 25, 30, 48, 50, 60, 72, 75, 85, 90, 100, 120, 144, 160, 165, 170, 175, 180, 200, 240, 280, 300, 360];

/** Factors from 1 down to `floor`, each with 3/4 of the pixels of the one before. */
export function resolutionSteps(floor: number): number[] {
  const steps = [1];
  const ratio = Math.sqrt(PIXELS_PER_STEP);
  for (let f = ratio; ; f *= ratio) {
    if (f < floor * 1.02) {
      // The floor is a step of its own unless the last step is already close to it.
      if (steps[steps.length - 1] > floor * 1.06) steps.push(floor);
      else steps[steps.length - 1] = floor;
      return steps;
    }
    steps.push(Math.round(f * 1000) / 1000);
  }
}

/** The middle value; sorts `values`. */
function median(values: number[]): number {
  values.sort((a, b) => a - b);
  return values[values.length >> 1];
}

export class ResolutionGovernor {
  /** Factor on top of the user's resolution setting. */
  factor = 1;
  /** Off: the factor stays 1, while the display's rate and the load are still followed. */
  enabled = true;
  /** The lowest factor. 0.75 keeps 56 % of the pixels; below that the picture softens faster than it gains. */
  floor = 0.75;
  /** Frames per second to hold; 0 follows the display. */
  target = 60;
  /** Milliseconds per frame that follow from the target and the display. */
  budget = 1000 / 60;
  /** The display's frame interval in ms, see the top of the file; 0 until known. */
  refresh = 0;
  /** Load of the last window, see the top of the file. */
  load = 0;
  private step = 0;
  private intervals: number[] = [];
  private gpu: number[] = [];
  private cpu: number[] = [];
  /** Refreshes between animation frames that drew nothing, see refreshed(). */
  private ticks: number[] = [];
  private elapsed = 0;
  /** Windows still to wait after a change: the window that spans it shows neither the old load nor the new one. */
  private hold = 0;
  private over = 0;
  private room = 0;
  /** The last change was a step down, or a step up: the next one in the same direction may follow at once. */
  private falling = false;
  private rising = false;
  private patience = 0;
  private sinceClimb = Infinity;
  /** A step up that may still be undone. */
  private trial = false;
  /** Paces of recent windows in which a frame came with every refresh. */
  private readonly paces: number[] = [];
  /** Without timestamps: the step a descent began at and the median interval before it, until it has paid. */
  private descent: { step: number; pace: number } | null = null;
  /** Without timestamps: windows left in which late frames at `blockedPace` do not start a descent, and the next block. */
  private blocked = 0;
  private blockedPace = 0;
  private block = BLOCK;

  /**
   * Call with the interval between two animation frames of which the first drew nothing, because the frame cap
   * (pacer.ts) held it back: a refresh of the display that neither the GPU nor the main thread delayed. While the
   * cap holds frames back, the frames' own intervals show the cap, not the display; these show the display.
   */
  refreshed(ms: number): void {
    if (!(ms > 0) || ms > 100) return;
    this.ticks.push(ms);
    if (this.ticks.length > 1024) this.ticks.splice(0, this.ticks.length - 512);
  }

  /** Call for every frame whose GPU time was measured, with its raw milliseconds, in any order with update(). */
  measure(gpu: number): void {
    if (!Number.isFinite(gpu) || gpu < 0) return;
    this.gpu.push(gpu);
    // While no frames are judged (a frozen page), keep only what one window could use.
    if (this.gpu.length > 1024) this.gpu.splice(0, this.gpu.length - 512);
  }

  /** Call once per frame. `interval`: ms since the last frame; `cpu`: main thread ms of the frame. True when the factor changed. */
  update(interval: number, cpu?: number): boolean {
    let changed = false;
    if (!this.enabled && (this.factor !== 1 || this.step !== 0)) {
      changed = this.factor !== 1;
      this.factor = 1;
      this.step = 0;
      this.over = this.room = 0;
      this.falling = this.rising = this.trial = false;
      this.descent = null;
    }
    if (!(interval > 0) || interval > HITCH_MS) return changed;
    this.intervals.push(interval);
    if (cpu !== undefined && Number.isFinite(cpu)) this.cpu.push(cpu);
    this.elapsed += interval;
    if (this.intervals.length < WINDOW_FRAMES || this.elapsed < WINDOW_MS) return changed;
    return this.judge() || changed;
  }

  /** Steps from full resolution, 0 = full. */
  get level(): number { return this.step; }

  private judge(): boolean {
    const sorted = this.intervals.sort((a, b) => a - b);
    const n = sorted.length;
    const ticks = this.ticks;
    // A capped rate that the display's refreshes do not divide alternates between two intervals (at 144 Hz two and
    // three refreshes for 60 frames): their median is either, their mean is the rate that is kept.
    const pace = ticks.length ? this.elapsed / n : sorted[n >> 1];
    // The latest samples, at most one per frame of the window; a quarter of the frames is enough for a median.
    const samples = this.gpu.slice(-n);
    const gpu = samples.length * 4 >= n ? median(samples) : undefined;
    const cpu = this.cpu.length * 2 >= n ? median(this.cpu) : undefined;
    this.intervals = [];
    this.gpu = [];
    this.cpu = [];
    this.ticks = [];
    this.elapsed = 0;

    // Frames held back by the cap come at its pace: then only the refreshes in between show the display.
    if (ticks.length >= 8) this.learnTicks(ticks.sort((x, y) => x - y));
    else if (!ticks.length) this.learn(sorted, pace, gpu, cpu);
    const wanted = this.target > 0 ? 1000 / this.target : this.refresh || 1000 / 60;
    this.budget = Math.max(wanted, this.refresh);
    const timed = gpu !== undefined;
    this.load = (timed ? gpu : pace) / this.budget;
    if (!this.enabled) return false;

    const late = pace > this.budget * LATE;
    const steps = resolutionSteps(this.floor);
    if (this.step >= steps.length) this.step = steps.length - 1;
    const next = this.step > 0 ? steps[this.step - 1] / steps[this.step] : 1;
    // With timestamps, late frames with a GPU that has time to spare wait for the main thread: fewer pixels would not help.
    // A step up needs the predicted load to pass the same test.
    const predicted = this.load * next * next;
    let overloaded = timed ? this.load > DROP_AT || (late && this.load > LATE_LOAD) : late;
    const roomy = timed ? predicted < CLIMB_BELOW && !(late && predicted > LATE_LOAD) : !late;
    const base = timed ? PATIENCE : PATIENCE_BLIND;
    if (!this.patience) this.patience = base;
    if (++this.sinceClimb > REGRET && this.trial) {
      this.trial = false;
      this.patience = Math.max(base, this.patience / 2);
    }
    // Without timestamps: frames at the pace that a descent did not help with are not the pixels' doing.
    if (this.blocked > 0) {
      this.blocked--;
      if (!late) this.blocked = 0;
      else if (!timed && pace < this.blockedPace * 1.2) overloaded = false;
    }

    if (this.hold > 0) { this.hold--; return false; }
    this.over = overloaded ? this.over + 1 : 0;
    this.room = !overloaded && roomy ? this.room + 1 : 0;
    if (overloaded) {
      this.rising = false;
      const descent = this.descent;
      if (descent && this.step + 1 >= steps.length) {
        // At the lowest step and still late. Frames that come clearly faster than before the descent show that it
        // helped, though not enough; otherwise it did not, and the factor goes back.
        this.descent = null;
        if (pace > descent.pace * NO_GAIN) {
          this.blocked = this.block;
          this.blockedPace = pace;
          this.block = Math.min(BLOCK_MOST, this.block * 2);
          this.falling = false;
          return this.go(descent.step, steps);
        }
      }
      if (this.step + 1 >= steps.length) return false;
      // A trial without timestamps goes back at the first late window: the step below was known to hold.
      const undo = this.trial && !timed;
      if (this.over < 2 && !this.falling && !undo) return false;
      if (this.trial) this.patience = Math.min(timed ? PATIENCE_MOST : PATIENCE_MOST_BLIND, this.patience * 2);
      if (!timed && !undo && !this.descent) this.descent = { step: this.step, pace };
      this.trial = false;
      this.falling = true;
      return this.go(this.step + 1, steps);
    }
    this.falling = false;
    this.descent = null;
    if (this.step === 0 || (this.room < this.patience && !(this.rising && roomy && timed))) {
      if (!roomy) this.rising = false;
      return false;
    }
    this.rising = true;
    this.trial = true;
    this.sinceClimb = 0;
    return this.go(this.step - 1, steps);
  }

  /** A window of even intervals that neither the GPU nor the main thread held up gives the display's pace. */
  private learn(sorted: number[], pace: number, gpu?: number, cpu?: number): void {
    const n = sorted.length;
    const even = sorted[n >> 2] > 0.9 * pace && sorted[(3 * n) >> 2] < 1.1 * pace;
    // Two refreshes per frame need the GPU or the main thread busy for more than one of them, and a display that fast.
    const twice = pace / 2 >= 1000 / 360;
    const busy = twice && ((gpu !== undefined && gpu >= 0.5 * pace) || (cpu !== undefined && cpu >= 0.5 * pace));
    // Without timestamps a GPU that needs two refreshes looks just like a display half as fast; only a pace at least as
    // fast as the target's (60 for the display's) cannot make the budget too lax.
    const doubtful = gpu === undefined && pace > 1030 / Math.max(this.target, 60);
    if (!even || busy || doubtful) return;
    this.pace(pace);
  }

  /** Refreshes that nothing held up: most of them one period of the display, a few two when the browser skipped one. */
  private learnTicks(sorted: number[]): void {
    const n = sorted.length;
    const pace = sorted[n >> 1];
    if (sorted[n >> 2] > 0.9 * pace && sorted[(3 * n) >> 2] < 1.1 * pace) this.pace(pace);
  }

  /** One window's pace of the display, snapped to a common rate; the display's period is the shortest of the last few. */
  private pace(pace: number): void {
    if (pace < 1000 / 400 || pace > 1000 / 20) return;
    const hz = 1000 / pace;
    const rate = RATES.find((r) => Math.abs(hz / r - 1) < 0.03) ?? hz;
    this.paces.push(1000 / rate);
    if (this.paces.length > 8) this.paces.shift();
    this.refresh = Math.min(...this.paces);
  }

  private go(step: number, steps: number[]): boolean {
    this.step = step;
    this.factor = steps[step];
    this.hold = 1;
    this.over = this.room = 0;
    return true;
  }
}
