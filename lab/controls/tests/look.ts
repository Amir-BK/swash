/** Looking around: latency, smoothness, no drift, dead stops, glide only after letting go. */
import { Rig, uneven, type Frame, type Pace } from '../rig.ts';
import type { Test } from '../tests.ts';

const FLAT = { flat: 1, waves: false, bodies: false } as const;
/** Radians per pixel of a right drag at 55 degrees. */
const AIM = 0.0021;

/** Right drag with constant speed; returns frames and what the hand did. */
function pan(speed: number, rate: number, pace: Pace, seconds = 0.8): { frames: Frame[]; start: number; rig: Rig } {
  const rig = new Rig({ ...FLAT, yaw: 0 });
  rig.mouse('pointermove', 200, 500);
  rig.run(0.2, pace);
  rig.press(2);
  const start = rig.now / 1000;
  rig.path(0, seconds, rate, (t) => [200 + speed * t, 500]);
  const from = rig.frames.length;
  rig.run(seconds, pace);
  return { frames: rig.frames.slice(from), start, rig };
}

/** Mean time in milliseconds by which the view trails the hand, in the steady part of a pan. */
function lag(frames: Frame[], start: number, speed: number): number {
  const steady = frames.filter((f) => f.t - start > 0.25);
  return (1000 * steady.reduce((sum, f) => sum + (f.t - start) - -f.yaw / (speed * AIM), 0)) / steady.length;
}

const rates = (frames: Frame[]): number[] => frames.slice(1).map((f, i) => (f.yaw - frames[i].yaw) / f.dt);
const spread = (v: number[]): number => { const m = v.reduce((a, b) => a + b, 0) / v.length; return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length) / Math.abs(m); };

export const lookTests: Test[] = [
  ['look: latency stays below one frame', (c) => {
    for (const [hz, frame] of [[60, 16.7], [144, 6.95]] as const) for (const speed of [60, 300, 1200, 4000]) {
      const { frames, start, rig } = pan(speed, 1000, hz, Math.min(0.8, 1600 / speed));
      c.within(`${hz} Hz, hand at ${speed} px/s, lag in ms`, lag(frames, start, speed), -1, Math.max(frame, 16.7));
      rig.dispose();
    }
  }],
  ['look: the first movement shows in the very next frame', (c) => {
    const rig = new Rig(FLAT);
    rig.mouse('pointermove', 900, 500);
    rig.run(0.2);
    rig.press(2);
    rig.run(0.1);
    rig.at(0.008, () => rig.mouse('pointermove', 930, 500));
    const before = rig.last.yaw;
    rig.run(1 / 60);
    c.within('share of a 30 px flick after one frame', (before - rig.last.yaw) / (30 * AIM), 0.25, 1);
    rig.run(2 / 60);
    c.within('share after three frames', (before - rig.last.yaw) / (30 * AIM), 0.97, 1.0001);
    rig.dispose();
  }],
  ['look: uneven mouse events become an even pan', (c) => {
    // 125 Hz mouse on a 60 Hz display: two events for one frame, three for the next.
    for (const speed of [150, 900]) {
      const { frames, rig } = pan(speed, 125, 60, 1);
      const steady = frames.slice(20);
      // What a camera would do that simply adds up what arrived.
      const raw = steady.map((f) => { const n = (t: number): number => Math.floor(t * 125 + 1e-6); return n(f.t - 1.2) - n(f.t - f.dt - 1.2); });
      c.within(`${speed} px/s, unevenness of the pan in %`, 100 * spread(rates(steady)), 0, 2.5);
      c.note(`without filter it would be ${(100 * spread(raw)).toFixed(1)} %`);
      rig.dispose();
    }
  }],
  ['look: exact distance, no overshoot, dead stop', (c) => {
    for (const pace of [30, 60, 144, uneven(3)]) {
      const rig = new Rig(FLAT);
      const name = typeof pace === 'number' ? `${pace} Hz` : 'uneven frames';
      rig.mouse('pointermove', 400, 500);
      rig.run(0.2, pace);
      rig.press(2);
      // Minimum jerk, as hands move: 500 px in 0.35 s, then the hand rests and lets go.
      rig.path(0.01, 0.36, 500, (t) => { const u = Math.min(1, t / 0.35); return [400 + 500 * u ** 3 * (10 - 15 * u + 6 * u * u), 500]; });
      rig.at(0.6, () => rig.lift(2));
      rig.run(1.2, pace);
      const { frames } = rig;
      const end = frames[frames.length - 1].yaw;
      c.near(`${name}, turned by`, -end, 500 * AIM, 1e-6);
      c.yes(`${name}, never beyond the goal`, frames.every((f) => f.yaw >= -500 * AIM - 1e-9));
      const tail = frames.filter((f) => f.t > 1.2 + 0.36 + 0.07 && f.t < 2.2);
      c.within(`${name}, movement left 70 ms after the hand stopped, in degrees`, (Math.max(...tail.map((f) => f.yaw)) - Math.min(...tail.map((f) => f.yaw))) * 57.3, 0, 0.02);
      rig.dispose();
    }
  }],
  ['look: glides only when the hand still moves at the release', (c) => {
    const run = (pause: number): { glide: number; time: number } => {
      const rig = new Rig(FLAT);
      rig.mouse('pointermove', 400, 500);
      rig.run(0.2);
      rig.press(2);
      rig.path(0, 0.2, 500, (t) => [400 + 1500 * t, 500]);
      rig.at(0.2 + pause, () => rig.lift(2));
      rig.run(0.2 + pause + 0.001);
      const at = rig.last.yaw;
      const from = rig.frames.length;
      rig.run(2);
      const after = rig.frames.slice(from);
      const total = after[after.length - 1].yaw - at;
      const settled = after.find((f) => Math.abs(f.yaw - after[after.length - 1].yaw) < 0.002)!;
      const monotone = after.every((f, i) => i === 0 || f.yaw <= after[i - 1].yaw + 1e-9);
      c.yes(`pause ${pause * 1000} ms, no swinging back`, monotone);
      rig.dispose();
      return { glide: -total * 57.3, time: settled.t - after[0].t };
    };
    const moving = run(0.001), resting = run(0.12);
    c.within('released in motion, glide in degrees', moving.glide, 10, 34);
    c.within('... for seconds', moving.time, 0.2, 1);
    c.within('released after a rest of 120 ms, glide in degrees', resting.glide, 0, 0.6);
  }],
  ['look: left drag on the sky keeps the sky under the pointer', (c) => {
    const rig = new Rig({ ...FLAT, pitch: 12 });
    rig.mouse('pointermove', 1300, 260);
    rig.run(0.2);
    const { controls } = rig;
    const ray = (): [number, number] => { const s = controls.state; const x = rig.state.cursor.x, y = rig.state.cursor.y; return [s.yaw - Math.atan(((2 * x) / 1920 - 1) * Math.tan(0.48) * (16 / 9)), s.pitch + Math.atan((1 - (2 * y) / 1080) * Math.tan(0.48))]; };
    const before = ray();
    rig.press(0);
    rig.path(0, 0.5, 250, (t) => [1300 - 900 * t, 260 + 200 * t]);
    rig.at(0.8, () => rig.lift(0));
    rig.run(1.2);
    const after = ray();
    c.within('slip to the side in degrees', Math.abs(after[0] - before[0]) * 57.3, 0, 4);
    c.within('slip upwards in degrees', Math.abs(after[1] - before[1]) * 57.3, 0, 1.5);
    c.yes('dragging left turns right', rig.last.yaw < -0.2, `${(rig.last.yaw * 57.3).toFixed(1)} degrees`);
    rig.dispose();
  }],
  ['look: settings', (c) => {
    const turn = (settings: Record<string, number | boolean>): [number, number] => {
      const rig = new Rig({ ...FLAT, settings });
      rig.mouse('pointermove', 800, 500);
      rig.run(0.5);
      rig.press(2);
      rig.path(0, 0.1, 500, (t) => [800 + 1000 * t, 500 + 500 * t]);
      rig.at(0.4, () => rig.lift(2));
      rig.run(1);
      const out: [number, number] = [-rig.last.yaw, -rig.last.pitch];
      rig.dispose();
      return out;
    };
    const [x, y] = turn({}), [fast] = turn({ sensitivity: 2 }), [, flipped] = turn({ invertY: true }), [narrow] = turn({ fov: 30 });
    c.near('yaw', x, 100 * AIM, 1e-3);
    c.near('pitch', y, 50 * AIM, 1e-3);
    c.near('twice the sensitivity', fast, 200 * AIM, 1e-3);
    c.near('inverted', flipped, -50 * AIM, 1e-3);
    c.near('narrow lens turns slower', narrow, 100 * AIM * (Math.tan(Math.PI / 12) / Math.tan(27.5 * Math.PI / 180)), 1e-3);
  }],
  ['look: never over the zenith', (c) => {
    const rig = new Rig(FLAT);
    rig.mouse('pointermove', 800, 1000);
    rig.run(0.1);
    rig.press(2);
    rig.path(0, 0.5, 250, (t) => [800, 1000 - 6000 * t]);
    rig.run(1);
    c.within('pitch in degrees', rig.last.pitch * 57.3, 80, 89);
    rig.path(0, 0.1, 250, (t) => [800, -2000 + 2000 * t]);
    rig.run(0.5);
    c.yes('comes back at once', rig.last.pitch * 57.3 < 70, `${(rig.last.pitch * 57.3).toFixed(1)}`);
    rig.dispose();
  }],
];
