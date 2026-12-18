/**
 * The resolution governor (src/app/resolution.ts) against synthetic frame times, without a browser:
 *
 *   node lab/resolution/check.ts
 *
 * Every case plays frames as App.start() feeds them: the interval since the last frame and the main thread's time
 * per frame, and the raw GPU time of each frame two frames later, when its timestamps would arrive. A frame costs
 * fixed GPU work plus work per pixel, so its GPU time follows the factor squared; with vsync the interval is the
 * next multiple of the display's period (or of a frame cap's) that covers both the GPU and the main thread. The GPU
 * time jitters by a few per cent with a fixed seed, so every run gives the same numbers. Exit code 1 if a case fails.
 */
import { FramePacer } from '../../src/app/pacer.ts';
import { ResolutionGovernor, resolutionSteps } from '../../src/app/resolution.ts';

/** GPU ms at full resolution split into work that does not scale with the pixels and work that does; CPU ms per frame. */
interface Load { fixed: number; pixels: number; cpu?: number }
interface Case {
  /** Display refresh in Hz. */
  hz?: number;
  /** A frame cap of the browser (an energy saver), in frames per second. */
  cap?: number;
  /** The setting 'fpsTarget': 0 follows the display. */
  target?: number;
  /** False: the device has no GPU timestamps. */
  timed?: boolean;
  seconds: number;
  /** Load at time t, in seconds. */
  load: (t: number) => Load;
  /** Frames out of the ordinary: a hitch of `ms` with that GPU time, or a stall without one (a tab switch). */
  hitch?: (t: number, frame: number) => { ms: number; gpu?: number } | null;
}
interface Result {
  changes: { t: number; factor: number }[];
  factor: number;
  governor: ResolutionGovernor;
  /** Seconds of frames that took longer than the target allows, seconds below full resolution, the frame rate at the end. */
  lateSeconds: number;
  lowSeconds: number;
  fps: number;
}

function play(c: Case): Result {
  const governor = new ResolutionGovernor();
  governor.target = c.target ?? 60;
  const period = Math.max(1000 / (c.hz ?? 60), c.cap ? 1000 / c.cap : 0);
  let seed = 7;
  const random = (): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  let t = 0, frame = 0, lateSeconds = 0, lowSeconds = 0;
  const pending: number[] = [];
  const changes: Result['changes'] = [];
  const recent: number[] = [];
  while (t < c.seconds) {
    const load = c.load(t);
    const cpu = load.cpu ?? 1;
    let gpu = (load.fixed + load.pixels * governor.factor ** 2) * (0.97 + 0.06 * random());
    // With vsync a frame takes whole periods; the GPU and the main thread work side by side.
    let interval = period * Math.max(1, Math.ceil(Math.max(gpu, cpu) / period - 1e-6));
    const odd = c.hitch?.(t, frame);
    if (odd) { interval = odd.ms; gpu = odd.gpu ?? gpu; }
    t += interval / 1000;
    frame++;
    if (interval > 1000 / (c.target || c.hz || 60) * 1.25 && interval < 250) lateSeconds += interval / 1000;
    if (governor.factor < 1) lowSeconds += interval / 1000;
    recent.push(interval);
    if (recent.length > 60) recent.shift();
    if (c.timed !== false) {
      pending.push(gpu);
      if (pending.length > 2) governor.measure(pending.shift()!);
    }
    if (governor.update(interval, odd ? undefined : cpu)) changes.push({ t: +t.toFixed(2), factor: governor.factor });
  }
  const fps = (recent.length * 1000) / recent.reduce((a, b) => a + b, 0);
  return { changes, factor: governor.factor, governor, lateSeconds: +lateSeconds.toFixed(1), lowSeconds: +lowSeconds.toFixed(1), fps: Math.round(fps) };
}

/**
 * As App.start() runs with the frame cap: the browser calls once per refresh, the pacer decides whether that call draws,
 * a call that draws nothing hands its refresh to the governor, and a drawn frame holds the next call back until its
 * GPU and main thread work fit into whole refreshes.
 */
function paced(c: Case): { result: Result; fps: number; intervals: string; spread: number } {
  const governor = new ResolutionGovernor();
  const pacer = new FramePacer();
  governor.target = pacer.target = c.target ?? 60;
  const period = 1000 / (c.hz ?? 60);
  let seed = 7;
  const random = (): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  let t = 0, lastCall = -1, lastDrawn = -1, skipped = false;
  const pending: number[] = [];
  const changes: Result['changes'] = [];
  const drawn: number[] = [];
  while (t < c.seconds * 1000) {
    const now = t;
    if (skipped && lastCall >= 0) governor.refreshed(now - lastCall);
    lastCall = now;
    if (!pacer.due(now)) { skipped = true; t += period; continue; }
    skipped = false;
    const load = c.load(now / 1000);
    const cpu = load.cpu ?? 1;
    const gpu = (load.fixed + load.pixels * governor.factor ** 2) * (0.97 + 0.06 * random());
    if (lastDrawn >= 0) {
      const interval = now - lastDrawn;
      drawn.push(interval);
      if (c.timed !== false) {
        pending.push(gpu);
        if (pending.length > 2) governor.measure(pending.shift()!);
      }
      if (governor.update(interval, cpu)) changes.push({ t: +(now / 1000).toFixed(2), factor: governor.factor });
    }
    lastDrawn = now;
    t += period * Math.max(1, Math.ceil(Math.max(gpu, cpu) / period - 1e-6));
  }
  const tail = drawn.slice(-240);
  const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
  const kinds = [...new Set(tail.map((v) => v.toFixed(1)))].sort();
  const spread = (Math.max(...tail) - Math.min(...tail)) / mean;
  return { result: { changes, factor: governor.factor, governor, lateSeconds: 0, lowSeconds: 0, fps: 1000 / mean }, fps: 1000 / mean, intervals: kinds.join('/') + ' ms', spread };
}

let failed = 0;
const check = (ok: boolean, text: string): void => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${text}`); if (!ok) failed++; };
const list = (r: Result, most = 12): string => {
  if (!r.changes.length) return 'none';
  const shown = r.changes.slice(0, most).map((c) => `${c.factor} at ${c.t} s`).join(', ');
  return r.changes.length > most ? `${shown}, ... (${r.changes.length} in all)` : shown;
};
const steps = resolutionSteps(0.75);
/** Each change moves one step of the ladder. */
const coarse = (r: Result): boolean => {
  let at = 0;
  return r.changes.every((c) => { const i = steps.indexOf(c.factor); const ok = i >= 0 && Math.abs(i - at) === 1; at = i; return ok; });
};
const ms = (v: number): string => v.toFixed(2);

console.log(`steps ${steps.join(', ')}`);

console.log('steady: 4 ms of GPU time at 60 Hz');
{
  const r = play({ seconds: 60, load: () => ({ fixed: 1, pixels: 3 }) });
  check(r.factor === 1 && r.changes.length === 0, `factor ${r.factor}, changes: ${list(r)}; budget ${ms(r.governor.budget)} ms, load ${r.governor.load.toFixed(2)}`);
  check(Math.abs(r.governor.refresh - 1000 / 60) < 1e-9, `the display's rate is learned: ${ms(r.governor.refresh)} ms`);
}

console.log('hitches: 4 ms, then a burst of 20 frames of 50 ms, one frame of 120 ms, a tab switch of 2 s and one of 400 ms');
{
  let burst = -1;
  const r = play({
    seconds: 60, load: () => ({ fixed: 1, pixels: 3 }),
    hitch: (t, frame) => {
      if (t >= 10 && burst < 0) burst = frame;
      if (burst >= 0 && frame - burst < 20) return { ms: 50, gpu: 50 };
      if (t >= 20 && t < 20.016) return { ms: 120, gpu: 120 };
      if (t >= 30 && t < 30.016) return { ms: 2000 };
      if (t >= 40 && t < 40.016) return { ms: 400 };
      return null;
    },
  });
  check(r.factor === 1 && r.changes.length === 0, `factor ${r.factor}, changes: ${list(r)}`);
}

console.log('GPU spikes near the threshold: one frame whose timestamps another program inflated, at 20 moments each');
{
  // 14.2 ms is a load of 0.85 at 60 fps, 14.7 ms one of 0.88; the frame itself takes as long as its GPU time.
  for (const [base, spike] of [[14.2, 1000], [14.2, 700], [14.7, 250], [14.7, 100], [13.3, 2000]] as const) {
    let drops = 0;
    for (let i = 0; i < 20; i++) {
      const at = 5 + i * 0.025;
      const r = play({ seconds: 20, load: () => ({ fixed: base * 0.3, pixels: base * 0.7 }), hitch: (t) => (t >= at && t < at + 0.016 ? { ms: spike, gpu: spike } : null) });
      if (r.changes.length) drops++;
    }
    check(drops === 0, `${base} ms (load ${(base / (1000 / 60)).toFixed(2)}), one frame of ${spike} ms: ${drops} of 20 step down`);
  }
}

console.log('sustained: 20 ms at full resolution (4 fixed, 16 by the pixels) for 20 s, then back to 4 ms');
{
  const r = play({ seconds: 60, load: (t) => (t < 20 ? { fixed: 4, pixels: 16 } : { fixed: 1, pixels: 3 }) });
  const down = r.changes.filter((c) => c.t < 20);
  const up = r.changes.filter((c) => c.t >= 20);
  const floorAt = down.find((c) => c.factor === 0.75)?.t ?? Infinity;
  check(down.length === 2 && down[1]?.factor === 0.75 && floorAt < 5, `down to the floor in two steps within 5 s: ${down.map((c) => `${c.factor} at ${c.t} s`).join(', ')}`);
  const backAt = up.find((c) => c.factor === 1)?.t ?? Infinity;
  check(up.length === 2 && backAt - 20 < 5, `back to 1 within 5 s once the load is gone: ${up.map((c) => `${c.factor} at ${c.t} s`).join(', ')}`);
  check(coarse(r), 'every change is one step');
}

console.log('fast displays');
{
  const held = play({ hz: 144, seconds: 30, load: () => ({ fixed: 2, pixels: 8 }) });
  check(held.factor === 1 && held.changes.length === 0, `144 Hz, 10 ms, target 60: stays at ${held.factor}, changes: ${list(held)}; budget ${ms(held.governor.budget)} ms`);
  // The display's rate shows once a frame is not held up by the GPU: here 2 s of sky before the beach.
  const chase = play({ hz: 144, target: 0, seconds: 30, load: (t) => (t < 2 ? { fixed: 1, pixels: 2 } : { fixed: 2, pixels: 8 }) });
  check(chase.factor < 1 && Math.abs(chase.governor.refresh - 1000 / 144) < 1e-9, `144 Hz, 10 ms, target "display": steps down to ${chase.factor}, changes: ${list(chase)}; display ${ms(chase.governor.refresh)} ms`);
  // 7.6 ms takes two refreshes of 6.94 ms: an even 13.9 ms that must not pass for a 72 Hz display.
  const two = play({ hz: 144, target: 120, seconds: 30, load: () => ({ fixed: 2.6, pixels: 5 }) });
  check(two.factor === 0.866 && two.fps === 144 && two.governor.budget === 1000 / 120,
    `144 Hz, 7.6 ms, target 120: steps down to ${two.factor} and runs at ${two.fps} fps, changes: ${list(two)}; budget ${ms(two.governor.budget)} ms, display ${ms(two.governor.refresh)} ms`);
  const above = play({ hz: 60, target: 120, seconds: 30, load: () => ({ fixed: 2, pixels: 6 }) });
  check(above.factor === 1 && Math.abs(above.governor.budget - 1000 / 60) < 1e-9, `60 Hz, 8 ms, target 120: the display's 60 count, stays at ${above.factor}, changes: ${list(above)}; budget ${ms(above.governor.budget)} ms`);
  const owner = play({ hz: 240, seconds: 60, load: () => ({ fixed: 1.92, pixels: 2.31 }) });
  check(owner.factor === 1 && owner.changes.length === 0, `240 Hz, 4.1 ms, target 60: stays at ${owner.factor}, changes: ${list(owner)}; display ${ms(owner.governor.refresh)} ms`);
}

console.log('the main thread is the limit: 25 ms of CPU, 6 ms of GPU');
{
  const r = play({ seconds: 30, load: () => ({ fixed: 2, pixels: 4, cpu: 25 }) });
  check(r.factor === 1 && r.changes.length === 0, `fewer pixels would not help: factor ${r.factor}, changes: ${list(r)}`);
  check(r.governor.refresh === 0 && Math.abs(r.governor.budget - 1000 / 60) < 1e-9, `33 ms frames do not pass for a 30 Hz display: display ${ms(r.governor.refresh)} ms, budget ${ms(r.governor.budget)} ms`);
}

console.log('a browser that caps the frame rate at 30 (an energy saver) on a 60 Hz display');
{
  const r = play({ cap: 30, seconds: 60, load: () => ({ fixed: 4, pixels: 12 }) });
  check(r.factor === 1 && r.changes.length === 0 && Math.abs(r.governor.budget - 1000 / 30) < 1e-9,
    `16 ms of GPU: the cap is the limit, not the GPU: factor ${r.factor}, changes: ${list(r)}; budget ${ms(r.governor.budget)} ms`);
  // Without timestamps the cap looks like a GPU that needs two refreshes: one descent finds out that it does not help.
  const blind = play({ cap: 30, timed: false, seconds: 120, load: () => ({ fixed: 2, pixels: 6 }) });
  check(blind.factor === 1 && blind.changes.length <= 3 && blind.lowSeconds <= 6, `no GPU timestamps, 8 ms, 2 minutes: factor ${blind.factor}, ${blind.lowSeconds} s below 1, changes: ${list(blind)}`);
}

console.log('no GPU timestamps');
{
  const calm = play({ timed: false, seconds: 30, load: () => ({ fixed: 1, pixels: 3 }) });
  check(calm.factor === 1 && calm.changes.length === 0, `4 ms, frames on time: factor ${calm.factor}, changes: ${list(calm)}`);
  // 20 ms for 30 s: down until frames are on time; trial steps up are undone at once while the load lasts, each later than the one before.
  const slow = play({ timed: false, seconds: 70, load: (t) => (t < 30 ? { fixed: 4, pixels: 16 } : { fixed: 1, pixels: 3 }) });
  const ups = slow.changes.filter((c, i) => c.t < 30 && i > 0 && c.factor > slow.changes[i - 1].factor);
  const undone = ups.every((u) => slow.changes.some((c) => c.t > u.t && c.t < u.t + 2 && c.factor < u.factor));
  const back = slow.changes.find((c) => c.t >= 30 && c.factor === 1);
  check(slow.changes[0]?.factor === 0.866 && slow.changes[0].t < 3 && ups.length <= 3 && undone && back !== undefined && back.t < 60 && slow.factor === 1,
    `20 ms for 30 s: steps down within 3 s, ${ups.length} trial steps up undone within 2 s during the load, back to 1 at ${back?.t} s: ${list(slow)}`);
  // A load that the step to 0.866 just meets, for five minutes: the trials grow rare.
  for (const pixels of [16, 14]) {
    const r = play({ timed: false, seconds: 300, load: () => ({ fixed: 4, pixels }) });
    check(r.changes.length <= 16 && r.lateSeconds <= 15, `${4 + pixels} ms for 5 minutes: ${r.changes.length} changes, ${r.lateSeconds} s of late frames: ${list(r)}`);
  }
  // The main thread holds the frames up; fewer pixels do not help. One descent finds that out and goes back.
  const cpu = play({ timed: false, seconds: 300, load: () => ({ fixed: 1, pixels: 3, cpu: 25 }) });
  check(cpu.factor === 1 && cpu.changes.length <= 6 && cpu.lowSeconds <= 12,
    `25 ms of CPU, 4 ms of GPU for 5 minutes: back at ${cpu.factor}, ${cpu.changes.length} changes, ${cpu.lowSeconds} s below 1: ${list(cpu)}`);
  // The same, but the GPU becomes the limit later, at the same pace of 33 ms: the block runs out and a descent pays.
  const turn = play({ timed: false, seconds: 400, load: (t) => (t < 60 ? { fixed: 1, pixels: 3, cpu: 25 } : { fixed: 4, pixels: 18 }) });
  check(turn.factor < 1, `25 ms of CPU for a minute, then 22 ms of GPU: factor ${turn.factor} at the end, changes: ${list(turn)}`);
}

console.log('the frame cap (src/app/pacer.ts) on displays faster than the target');
{
  for (const [hz, target, gpu] of [[240, 60, 4], [144, 60, 4], [165, 60, 4], [240, 120, 4], [60, 60, 4], [240, 0, 2], [75, 60, 4]] as const) {
    const r = paced({ hz, target, seconds: 20, load: () => ({ fixed: gpu * 0.3, pixels: gpu * 0.7 }) });
    const want = target > 0 ? Math.min(target, hz) : hz;
    const even = hz % (target || hz) === 0 ? r.spread < 0.2 : true;
    check(Math.abs(r.fps - want) < want * 0.01 && even && r.result.factor === 1 && Math.abs(r.result.governor.refresh - 1000 / hz) < 1e-9,
      `${hz} Hz, target ${target || 'display'}: ${r.fps.toFixed(2)} fps, intervals ${r.intervals}, display ${ms(r.result.governor.refresh)} ms, factor ${r.result.factor}`);
  }
  // The cap does not hide a GPU that is too slow: 240 Hz, target 60, 20 ms of GPU time steps down as at 60 Hz.
  const heavy = paced({ hz: 240, target: 60, seconds: 30, load: (t) => (t < 15 ? { fixed: 4, pixels: 16 } : { fixed: 1, pixels: 3 }) });
  check(heavy.result.changes.some((c) => c.t < 15 && c.factor === 0.75) && heavy.result.factor === 1,
    `240 Hz, target 60, 20 ms for 15 s then 4 ms: changes ${list(heavy.result)}`);
  const blind = paced({ hz: 144, target: 60, timed: false, seconds: 60, load: () => ({ fixed: 1.2, pixels: 2.8 }) });
  check(blind.result.factor === 1 && blind.result.changes.length === 0 && Math.abs(blind.fps - 60) < 0.6,
    `144 Hz, target 60, no GPU timestamps: ${blind.fps.toFixed(2)} fps, changes ${list(blind.result)}`);
}

console.log('a load that changes with the view: 18 ms and 9 ms in turn, every 3 s, for 2 minutes');
{
  const r = play({ seconds: 120, load: (t) => (Math.floor(t / 3) % 2 === 0 ? { fixed: 4, pixels: 14 } : { fixed: 2, pixels: 7 }) });
  const late = r.changes.filter((c) => c.t >= 60).length;
  check(r.changes.length <= 6 && late === 0 && coarse(r), `${r.changes.length} changes, ${late} in the second minute: ${list(r)}`);
}

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
