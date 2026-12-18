/** Walking, wading, swimming, diving, flying: same way at any frame rate, no jerks, never inside anything. */
import { Rig, uneven, type Frame, type Pace } from '../rig.ts';
import type { Test } from '../tests.ts';
import { stepLength } from '../../../src/app/controls/Steps.ts';
import { CROUCHED, EYE_HEIGHT, RUN, WALK } from '../../../src/app/controls/Walker.ts';

const FLAT = { flat: 1, waves: false, bodies: false } as const;
const PACES: [string, Pace][] = [['30 Hz', 30], ['60 Hz', 60], ['144 Hz', 144], ['uneven', uneven(7)]];

const way = (f: Frame[]): number => Math.hypot(f[f.length - 1].x - f[0].x, f[f.length - 1].z - f[0].z);

/** Largest change of velocity per second between frames, as a visitor would feel it. */
export function roughness(frames: Frame[], axis: 'x' | 'y' | 'z'): number {
  let worst = 0;
  for (let i = 2; i < frames.length; i++) {
    const a = (frames[i - 1][axis] - frames[i - 2][axis]) / frames[i - 1].dt, b = (frames[i][axis] - frames[i - 1][axis]) / frames[i].dt;
    worst = Math.max(worst, Math.abs(b - a) / ((frames[i].dt + frames[i - 1].dt) / 2));
  }
  return worst;
}

export const moveTests: Test[] = [
  ['walk: same distance at any frame rate', (c) => {
    for (const [what, codes, hold] of [['walk 3 s', ['KeyW'], 3], ['run 3 s', ['KeyW', 'ShiftLeft'], 3], ['diagonal 2 s', ['KeyW', 'KeyD'], 2], ['tap 80 ms', ['KeyW'], 0.08]] as const) {
      const ways = PACES.map(([, pace]) => {
        const rig = new Rig({ ...FLAT, settings: { sway: 0 } });
        rig.run(0.2, pace);
        for (const code of codes) rig.hold(code, 0.0123, 0.0123 + hold);
        rig.run(hold + 1.5, pace);
        const d = way(rig.frames);
        rig.dispose();
        return d;
      });
      const mean = ways.reduce((a, b) => a + b, 0) / ways.length;
      c.within(`${what}: ${ways.map((w) => w.toFixed(4)).join(' / ')} m, spread in %`, (100 * (Math.max(...ways) - Math.min(...ways))) / mean, 0, 1);
    }
  }],
  ['walk: starts and stops softly, then stands still', (c) => {
    const rig = new Rig({ ...FLAT, settings: { sway: 0 } });
    rig.run(0.2);
    rig.hold('KeyW', 0, 1.5);
    rig.run(4);
    const f = rig.frames;
    const speed = (i: number): number => Math.hypot(f[i].x - f[i - 1].x, f[i].z - f[i - 1].z) / f[i].dt;
    const at = (t: number): number => f.findIndex((v) => v.t >= 1.2 + t);
    c.near('speed', speed(at(1.2)), WALK, 0.02);
    c.within('90 % of it after seconds', f.findIndex((_, i) => i > 1 && speed(i) > 0.9 * WALK) / 60 - 0.2, 0.05, 0.4);
    c.within('largest acceleration in m/s2', Math.max(roughness(f, 'x'), roughness(f, 'z')), 1, 26);
    const rest = f.filter((v) => v.t > 1.2 + 1.5 + 0.7);
    c.yes('not a hair of drift after 0.7 s', rest.every((v) => v.x === rest[0].x && v.z === rest[0].z && v.y === rest[0].y && v.yaw === rest[0].yaw));
    rig.dispose();
  }],
  ['walk: footprints left and right at the length of a real step', (c) => {
    for (const [what, codes, speed] of [['walking', ['KeyW'], WALK], ['running', ['KeyW', 'ShiftLeft'], RUN]] as const) {
      const counts = PACES.map(([name, pace]) => {
        const rig = new Rig({ ...FLAT, eye: [0, 2.7, 20], yaw: 0 });
        for (const code of codes) rig.hold(code, 0, 6);
        rig.run(6, pace);
        const s = rig.stamps.slice(2, -1);
        const gaps = s.slice(1).map((v, i) => Math.abs(v.z - s[i].z));
        const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
        if (name === '60 Hz') {
          c.near(`${what}: step length in m`, mean, stepLength(speed), 0.02);
          c.within(`${what}: longest minus shortest in m`, Math.max(...gaps) - Math.min(...gaps), 0, 0.09);
          c.yes(`${what}: left and right take turns`, s.every((v, i) => i === 0 || v.kind !== s[i - 1].kind));
          const left = s.filter((v) => v.kind === 'foot-left'), right = s.filter((v) => v.kind === 'foot-right');
          const x = (a: typeof s): number => a.reduce((n, v) => n + v.x, 0) / a.length;
          c.within(`${what}: left foot is left of the right one by m`, x(right) - x(left), 0.05, 0.2);
          const angle = (a: typeof s): number => a.reduce((n, v) => n + v.angle, 0) / a.length;
          c.near(`${what}: prints point where the visitor goes (-90 degrees is out to sea)`, ((angle(left) + angle(right)) / 2) * 57.2958, -90, 0.01);
          c.yes(`${what}: toes point outwards`, angle(left) < angle(right), `${(angle(left) * 57.3).toFixed(1)} / ${(angle(right) * 57.3).toFixed(1)}`);
        }
        rig.dispose();
        return mean;
      });
      c.within(`${what}: step length at 30, 60, 144 Hz and uneven, spread in %`, (100 * (Math.max(...counts) - Math.min(...counts))) / counts[0], 0, 1.5);
    }
  }],
  ['walk: standing still leaves two feet side by side', (c) => {
    const rig = new Rig({ ...FLAT, eye: [0, 2.7, 10] });
    rig.hold('KeyW', 0, 1.7);
    rig.run(4);
    const { eye } = { eye: rig.state.position };
    const last = rig.stamps.slice(-2);
    c.yes('one left, one right', new Set(last.map((s) => s.kind)).size === 2);
    c.within('both close to the body, m', Math.max(...last.map((s) => Math.hypot(s.x - eye.x, s.z - eye.z))), 0, 0.42);
    const n = rig.stamps.length;
    rig.run(5);
    c.yes('no marching on the spot', rig.stamps.length === n);
    rig.mouse('pointermove', 900, 500);
    rig.press(2);
    rig.path(0, 1, 250, (t) => [900 - 1400 * t, 500]);
    rig.run(1);
    rig.lift(2);
    rig.run(2);
    c.within('feet follow a turn of 168 degrees, new prints', rig.stamps.length - n, 2, 2);
    rig.dispose();
  }],
  ['walk: over the dunes without shaking', (c) => {
    const rig = new Rig({ waves: false, bodies: false, eye: [-6, 3, 4], yaw: 180, settings: { sway: 0 } });
    rig.hold('KeyW', 0, 6);
    rig.run(6);
    c.within('largest vertical acceleration in m/s2', roughness(rig.frames.slice(5), 'y'), 0, 5);
    let low = Infinity;
    for (const f of rig.frames) low = Math.min(low, f.y - rig.world.height(f.x, f.z));
    c.within('lowest eye above the sand in m', low, 1.55, 1.75);
    rig.dispose();
  }],
  ['sway: gentle, vertical twice per stride, gone when standing', (c) => {
    const run = (sway: number): Frame[] => { const rig = new Rig({ ...FLAT, settings: { sway } }); rig.hold('KeyW', 0, 4); rig.run(6); rig.dispose(); return rig.frames; };
    const plain = run(0), swaying = run(1);
    const up = swaying.slice(120, 230).map((f, i) => f.y - plain[i + 120].y);
    // A walking head rises and falls by about a centimetre; the default setting is one half.
    c.within('height of the sway at full setting, mm', 1000 * (Math.max(...up) - Math.min(...up)), 15, 26);
    c.within('largest vertical acceleration in m/s2', roughness(swaying.slice(60, 230), 'y'), 0, 12);
    c.near('back at rest', swaying[swaying.length - 1].y, plain[plain.length - 1].y, 1e-9);
    c.yes('never turns the view', swaying.every((f) => f.yaw === 0 && f.pitch === 0));
  }],
  ['crouch: hold, tap, close up', (c) => {
    const rig = new Rig(FLAT);
    rig.hold('KeyC', 0, 2.2);
    rig.run(2.2);
    c.near('held: eyes over the sand in m', rig.last.y - 1, 0.25, 0.04);
    rig.run(1.6);
    c.near('released: up again', rig.last.y - 1, EYE_HEIGHT, 0.01);
    rig.hold('KeyC', 0, 0.1);
    rig.run(1.6);
    c.near('tapped: stays low', rig.last.y - 1, CROUCHED, 0.01);
    rig.hold('KeyC', 0, 0.1);
    rig.run(1.6);
    c.near('tapped again: up', rig.last.y - 1, EYE_HEIGHT, 0.01);
    c.within('largest vertical acceleration in m/s2', roughness(rig.frames, 'y'), 0, 40);
    rig.dispose();
  }],
  ['jump: flies like a body and lands softly on both feet', (c) => {
    const tops = PACES.map(([, pace]) => {
      const rig = new Rig({ ...FLAT, settings: { sway: 0 } });
      rig.run(0.2, pace);
      rig.hold('Space', 0, 0.1);
      rig.run(1.6, pace);
      const top = Math.max(...rig.frames.map((f) => f.y)) - 2.7;
      c.within('prints', rig.stamps.length, 2, 2);
      c.near('ends at', rig.last.y, 2.7, 0.002);
      rig.dispose();
      return top;
    });
    c.within(`height ${tops.map((t) => t.toFixed(3)).join(' / ')} m, spread in %`, (100 * (Math.max(...tops) - Math.min(...tops))) / tops[0], 0, 4);
  }],
  ['sea: wade in, float, swim, dive, come back', (c) => {
    const rig = new Rig({ bodies: false, eye: [-4, 1.7, -2], yaw: 0, settings: { sway: 0 } });
    rig.hold('KeyW', 0, 22);
    rig.run(22);
    const modes = rig.frames.map((f) => f.mode).filter((m, i, a) => m !== a[i - 1]);
    c.yes('modes on the way out', modes.join(' ') === 'walk swim', modes.join(' '));
    const v = (f: Frame[]): number => way(f) / (f[f.length - 1].t - f[0].t);
    const swim = rig.frames.slice(-120);
    c.within('swimming speed in m/s', v(swim), 0.9, 1.5);
    c.within('largest vertical acceleration in m/s2', roughness(rig.frames, 'y'), 0, 8);
    const wading = rig.frames.filter((f) => { const d = -rig.world.height(f.x, f.z); return d > 0.6 && d < 0.8; });
    c.within('wading through 0.7 m of water in m/s', v(wading), 0.7, 1.4);
    const eye = rig.frames.slice(-240).map((f) => f.y - rig.world.sea(f.x, f.z, f.t - 1));
    c.within('eyes over the water while swimming, lowest in m', Math.min(...eye), 0.08, 0.3);
    c.yes('no prints under water', rig.stamps.every((s) => rig.world.height(s.x, s.z) > -0.25));
    c.yes('wading can be heard', rig.sounds.some((s) => s.kind === 'wade') && rig.sounds.some((s) => s.kind === 'step-water'));

    const from = rig.frames.length;
    rig.hold('KeyC', 0, 2.2);
    rig.run(2.2);
    c.yes('diving', rig.last.mode === 'dive' && rig.state.submersion === 1, `${rig.last.mode}, eyes at ${rig.last.y.toFixed(2)} m`);
    c.yes('diving can be heard once', rig.sounds.filter((s) => s.kind === 'dive').length === 1);
    rig.run(1.5);
    const still = rig.frames.slice(-30);
    c.within('hangs still in the deep, speed in m/s', Math.hypot(way(still), still[29].y - still[0].y) / 0.5, 0, 0.2);
    rig.hold('KeyW', 0, 2);
    rig.run(2);
    c.within('swims under water in m/s', v(rig.frames.slice(-30)), 1, 1.5);
    rig.hold('Space', 0, 4);
    rig.run(4.5);
    c.yes('surfaces', rig.last.mode === 'swim' && rig.state.submersion === 0, rig.last.mode);
    c.yes('surfacing can be heard once', rig.sounds.filter((s) => s.kind === 'surface').length === 1);
    c.within('largest vertical acceleration in m/s2', roughness(rig.frames.slice(from), 'y'), 0, 14);
    let low = Infinity;
    for (const f of rig.frames) low = Math.min(low, f.y - rig.world.height(f.x, f.z));
    c.within('lowest eye above the bed in m', low, 0.12, 9);
    rig.dispose();
  }],
  ['sea: dive to the bed, up the slope and out on foot', (c) => {
    const rig = new Rig({ bodies: false, eye: [-4, 0.3, -16], yaw: 180, pitch: -8, settings: { sway: 0 } });
    rig.run(1);
    c.yes('starts swimming', rig.last.mode === 'swim');
    rig.hold('KeyC', 0, 2.5);
    rig.run(2.5);
    rig.hold('KeyW', 0, 14);
    rig.run(16);
    const modes = rig.frames.map((f) => f.mode).filter((m, i, a) => m !== a[i - 1]);
    c.yes('modes', modes.join(' ').startsWith('swim dive') && modes[modes.length - 1] === 'walk', modes.join(' '));
    c.near('stands upright on the beach', rig.last.y - rig.world.height(rig.last.x, rig.last.z), 1.7, 0.05);
    c.within('largest vertical acceleration in m/s2', roughness(rig.frames, 'y'), 0, 16);
    rig.dispose();
  }],
  ['stones: around a boulder, up a step, down from a block', (c) => {
    const rig = new Rig({ flat: 1, waves: false, bodies: false, eye: [0, 2.7, 6], yaw: 0, settings: { sway: 0 } });
    rig.world.add('sphere', 0.95, 0.15, 2, { fixed: true, sink: 0.3 });
    rig.hold('KeyW', 0, 7);
    rig.run(7);
    const b = rig.world.bodies[0];
    c.within('closest to the middle of the boulder in m', Math.min(...rig.frames.map((f) => Math.hypot(f.x - b.p.x, f.z - b.p.z))), 1.05, 1.4);
    c.within('gets past it, z', rig.last.z, -6, 1);
    rig.dispose();

    const step = new Rig({ flat: 1, waves: false, bodies: false, eye: [0, 2.7, 6], yaw: 0, settings: { sway: 0 } });
    step.world.add('box', { x: 1, y: 0.15, z: 1 }, 0, 3, { fixed: true, sink: 0 });
    step.world.add('box', { x: 1, y: 0.3, z: 1 }, 0, 1, { fixed: true, sink: 0 });
    step.world.add('box', { x: 1, y: 0.6, z: 1 }, 0, -2.5, { fixed: true, sink: 0 });
    step.hold('KeyW', 0, 6);
    step.run(6);
    const top = Math.max(...step.frames.map((f) => f.y));
    c.near('stood on the second step, eyes at', top, 1.7 + 1 + 0.6, 0.01);
    c.within('largest vertical acceleration on steps of 0.3 m in m/s2', roughness(step.frames, 'y'), 0, 70);
    c.within('stops in front of a wall of 1.2 m, z', step.last.z, -1.5 + 0.2, -1.5 + 0.4);
    c.yes('comes down and stands on the sand', Math.abs(step.last.y - 2.7) < 0.01, step.last.y.toFixed(3));
    step.dispose();
  }],
  ['edges: nobody leaves the beach on foot', (c) => {
    for (const yaw of [0, 90, 180, 270]) {
      const rig = new Rig({ flat: 1, waves: false, bodies: false, eye: [25 * -Math.sin(yaw / 57.3), 2.7, 25 * -Math.cos(yaw / 57.3)], yaw, settings: { sway: 0 } });
      rig.hold('KeyW', 0, 9).hold('ShiftLeft', 0, 9);
      rig.run(9);
      c.within(`direction ${yaw}: stops at`, Math.max(Math.abs(rig.last.x), Math.abs(rig.last.z)), 31, 33.6);
      c.within('... with a deceleration in m/s2 of at most', Math.max(roughness(rig.frames.slice(30), 'x'), roughness(rig.frames.slice(30), 'z')), 0, 9);
      rig.dispose();
    }
  }],
  ['fly: up and away, soft limits, lands on the beach', (c) => {
    const rig = new Rig({ bodies: false, eye: [-4, 1.7, 1], pitch: 10, settings: { sway: 0 } });
    rig.hold('KeyF', 0, 0.1);
    rig.hold('Space', 0.2, 2);
    rig.run(2.5);
    c.yes('flying', rig.last.mode === 'fly', `${rig.last.y.toFixed(1)} m up`);
    rig.hold('KeyW', 0, 30).hold('ShiftLeft', 0, 30);
    rig.run(30);
    c.within('furthest out', Math.max(Math.abs(rig.last.x), Math.abs(rig.last.z)), 130, 170);
    c.within('highest', Math.max(...rig.frames.map((f) => f.y)), 5, 66);
    rig.hold('KeyF', 0, 0.1);
    rig.run(8);
    c.yes('back on the island or in the water around it', rig.last.mode !== 'fly' && Math.max(Math.abs(rig.last.x), Math.abs(rig.last.z)) < 34, `${rig.last.mode} at ${rig.last.x.toFixed(1)}, ${rig.last.z.toFixed(1)}`);
    rig.dispose();

    const down = new Rig({ ...FLAT, settings: { sway: 0 } });
    down.hold('KeyF', 0, 0.1).hold('Space', 0.2, 2.4);
    down.run(4);
    const high = down.last.y;
    down.hold('KeyF', 0, 0.1);
    const from = down.frames.length;
    down.run(7);
    c.yes('stands on the sand again', down.last.mode === 'walk' && Math.abs(down.last.y - 2.7) < 0.01, `${high.toFixed(1)} -> ${down.last.y.toFixed(3)}`);
    c.within('descent: largest acceleration in m/s2', roughness(down.frames.slice(from + 2), 'y'), 0, 45);
    down.dispose();
  }],
  ['wheel: zooms like a lens and leaves the visitor where they stand', (c) => {
    const lens = (magnify: number) => (2 * Math.atan(Math.tan((55 * Math.PI) / 360) / magnify) * 180) / Math.PI;
    const rig = new Rig({ ...FLAT, pitch: -10, settings: { sway: 0 } });
    rig.mouse('pointermove', 1100, 800);
    rig.run(0.3);
    const start = { ...rig.last };
    rig.at(0.01, () => rig.wheel(-100));
    rig.run(1.2);
    c.near('one notch magnifies by about a fifth, field of view in degrees', rig.camera.fov, lens(Math.exp(0.2)), 0.01);
    c.within('the visitor stays where they stand, m', Math.hypot(rig.last.x - start.x, rig.last.y - start.y, rig.last.z - start.z), 0, 0.01);
    for (let i = 0; i < 14; i++) rig.at(0.1 * i, () => rig.wheel(-100));
    rig.run(3);
    c.near('many notches stop at 8 x', rig.camera.fov, lens(8), 0.01);
    for (let i = 0; i < 14; i++) rig.at(0.1 * i, () => rig.wheel(100));
    rig.run(3);
    c.near('and back to the plain view', rig.camera.fov, 55, 0.01);
    c.within('the visitor still stands there, m', Math.hypot(rig.last.x - start.x, rig.last.y - start.y, rig.last.z - start.z), 0, 0.01);
    rig.dispose();
  }],
  ['click far away: walks there and stops in front of it', (c) => {
    const rig = new Rig({ ...FLAT, pitch: 0, settings: { sway: 0 } });
    rig.mouse('pointermove', 1200, 600);
    rig.run(0.3);
    const goal = { ...rig.state.hover.point };
    c.yes('far', rig.state.hover.kind === 'far', `${rig.state.hover.distance.toFixed(1)} m`);
    rig.press(0);
    rig.run(0.08);
    rig.lift(0);
    rig.run(14);
    c.near('stops one step short, distance to the spot in m', Math.hypot(rig.last.x - goal.x, rig.last.z - goal.z), 1.3, 0.06);
    const n = rig.frames.length;
    rig.run(1);
    c.yes('and stands', rig.frames.slice(n).every((f) => f.x === rig.last.x && f.z === rig.last.z));
    rig.dispose();
  }],
];
