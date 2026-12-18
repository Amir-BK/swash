/**
 * Tests of the rigid body solver without a browser:
 *   node lab/physics/headless.ts [name ...]
 * The test "walk" drives the real Walker of the controls and needs
 *   node --experimental-transform-types lab/physics/headless.ts walk
 * The measurement "crowd" (what spawned stones cost the solver, about two minutes) runs only when named.
 */
import { Engine, STEP } from '../../src/physics/Engine.ts';
import type { Rigid } from '../../src/physics/Rigid.ts';
import type { InteractionWorld } from '../../src/app/contracts.ts';
import { SyntheticBeach, stonePoints, tick, type BeachOptions } from './synthetic.ts';

const only = process.argv.slice(2);
const f = (v: number, d = 3): string => v.toFixed(d);
let failed = 0;
const check = (ok: boolean, text: string): void => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${text}`); if (!ok) failed++; };

async function scene(o: BeachOptions = {}): Promise<{ e: Engine; beach: SyntheticBeach }> {
  const e = await Engine.create();
  const beach = new SyntheticBeach({ size: 1024, ...o });
  for (let i = 0; i < 12; i++) tick(e, beach);
  return { e, beach };
}
function stone(e: Engine, r: number, x: number, y: number, z: number, seed = 1, squash = 0.7, mass?: number): Rigid {
  return e.add({ kind: 'rock', shape: e.hull(stonePoints(r, seed, squash)), position: { x, y, z }, mass });
}
const run = (e: Engine, beach: SyntheticBeach, seconds: number, each?: (t: number) => void): void => {
  for (let t = 0; t < seconds; t += 1 / 60) { tick(e, beach); each?.(t); }
};

const tests: Record<string, () => Promise<void>> = {
  async drop() {
    console.log('drop: sink depth and calm after landing');
    for (const [name, moisture, looseness] of [['dry', 0.05, 0.2], ['damp', 0.55, 0], ['flooded loose', 1, 0.8]] as const) {
      for (const [r, height] of [[0.025, 0.5], [0.06, 0.5], [0.15, 0.02], [0.15, 0.8], [0.22, 0.5]] as const) {
        const { e, beach } = await scene({ moisture, looseness });
        const b = stone(e, r, 0.3, r + height, 0.2);
        let calmAt = -1, worst = 0, path = 0, sleptAt = -1;
        const last = { x: 0, y: 0, z: 0 };
        run(e, beach, 4, (t) => {
          if (calmAt < 0 && t > 0.1 && b.contacts > 0 && b.speed < 0.001) calmAt = t;
          if (b.asleep && sleptAt < 0) sleptAt = t;
          if (calmAt >= 0 && t > calmAt + 0.3) { worst = Math.max(worst, b.speed); path += Math.hypot(b.p[0] - last.x, b.p[1] - last.y, b.p[2] - last.z); }
          last.x = b.p[0]; last.y = b.p[1]; last.z = b.p[2];
        });
        const sink = -(b.p[1] + b.lowest());
        console.log(`  ${name.padEnd(14)} r ${f(r)} m ${f(b.mass, 2).padStart(6)} kg from ${f(height, 2)} m: sink ${f(sink * 100, 2)} cm (${f((sink / (2 * r)) * 100, 0)} %), calm ${f(calmAt, 2)} s, asleep ${f(sleptAt, 2)} s, later ${f(worst * 1000, 2)} mm/s, path ${f(path * 1000, 2)} mm, pressed ${f(beach.height(b.p[0], b.p[2]) * 100, 1)} cm`);
        check(sink > 0 && sink < 2 * r && worst < 0.001 && sleptAt > 0, `${name} r=${r}`);
      }
    }
  },

  async slope() {
    console.log('slope: no creep on the beach face');
    const { e, beach } = await scene({ height: (_x, z) => 0.11 * z, moisture: 0.8 });
    const list = [0.02, 0.05, 0.1, 0.2].map((r, i) => stone(e, r, i, 0.11 * 0 + r, 0, i + 3));
    run(e, beach, 3);
    const from = list.map((b) => [...b.p]);
    run(e, beach, 20);
    list.forEach((b, i) => check(Math.hypot(b.p[0] - from[i][0], b.p[1] - from[i][1], b.p[2] - from[i][2]) < 5e-4, `r ${b.shape.meanRadius.toFixed(3)} moved ${f(Math.hypot(b.p[0] - from[i][0], b.p[1] - from[i][1], b.p[2] - from[i][2]) * 1000)} mm in 20 s, asleep ${b.asleep}`));
  },

  async pile() {
    console.log('pile: stones on stones');
    const { e, beach } = await scene({ moisture: 0.5 });
    const list: Rigid[] = [];
    for (let k = 0; k < 4; k++) for (let i = 0; i < 4 - k; i++) for (let j = 0; j < 4 - k; j++) list.push(stone(e, 0.11, (i - (3 - k) / 2) * 0.26, 0.14 + k * 0.24, (j - (3 - k) / 2) * 0.26, i * 7 + j * 3 + k, 0.8));
    let slept = -1;
    run(e, beach, 8, (t) => { if (slept < 0 && t > 0.5 && list.every((b) => b.asleep)) slept = t; });
    const from = list.map((b) => [...b.p]);
    const top = Math.max(...list.map((b) => b.p[1]));
    run(e, beach, 5);
    const moved = Math.max(...list.map((b, i) => Math.hypot(b.p[0] - from[i][0], b.p[1] - from[i][1], b.p[2] - from[i][2])));
    console.log(`  ${list.length} stones, all asleep after ${f(slept, 2)} s, highest centre ${f(top)} m, moved later ${f(moved * 1000)} mm, awake ${e.awake}`);
    check(slept > 0 && moved < 1e-3, 'pile rests');
    check(top > 0.3, 'pile still is a pile');
  },

  async dig() {
    console.log('dig: a stone at the edge of a growing hole tips in');
    const { e, beach } = await scene({ moisture: 0.5 });
    const b = stone(e, 0.12, 0, 0.14, 0, 5);
    run(e, beach, 2);
    const before = [...b.p];
    const was = b.asleep;
    // Hole grows next to it: radius 35 cm, centre 30 cm away.
    for (let k = 0; k < 60; k++) {
      beach.shape(-0.3, -0.6, 1, 0.6, (x, z, h) => { const d = Math.hypot(x - 0.3, z); return d < 0.35 ? Math.min(h, h - 0.006 * (1 - (d / 0.35) ** 2)) : h; });
      tick(e, beach);
    }
    run(e, beach, 4);
    const turned = 2 * Math.acos(Math.min(1, Math.abs(b.q[3])));
    console.log(`  asleep before ${was}; moved ${f(b.p[0] - before[0])} m sideways, ${f(b.p[1] - before[1])} m down, turned ${f((turned * 180) / Math.PI, 0)} deg, asleep ${b.asleep}, sand below ${f(beach.height(b.p[0], b.p[2]))}, lowest ${f(b.p[1] + b.lowest())}`);
    check(was && b.p[0] - before[0] > 0.03 && b.p[1] - before[1] < -0.05 && b.asleep, 'tipped into the hole and rests');
    check(b.p[1] + b.lowest() > beach.height(b.p[0], b.p[2]) - 0.03, 'lies on the floor of the hole');
  },

  async fast() {
    console.log('fast: thrown stones stop in sand and at rocks');
    for (const [r, v] of [[0.03, 16], [0.05, 12], [0.1, 8]] as const) {
      const { e, beach } = await scene({ moisture: 0.6 });
      const b = stone(e, r, 0, 1.6, 0);
      b.v.set([v * 0.7, -v * 0.7, 0]);
      let low = 1;
      run(e, beach, 3, () => { low = Math.min(low, b.p[1] + b.lowest()); });
      console.log(`  r ${r} at ${v} m/s: deepest ${f(low * 100, 1)} cm, ends ${f((b.p[1] + b.lowest()) * 100, 1)} cm, ${f(b.p[0], 2)} m away, asleep ${b.asleep}`);
      check(low > -2.2 * r - 0.02 && b.asleep, 'stopped');
    }
    for (const [y, vy] of [[0.3, 0.3], [0.6, -2.5], [0.15, 1]] as const) {
      const { e, beach } = await scene({ moisture: 0.6 });
      const wall = e.add({ kind: 'rock', fixed: true, shape: e.hull(stonePoints(0.6, 9)), position: { x: 2, y: 0.3, z: 0 } });
      const b = stone(e, 0.025, 0, y, 0);
      b.v.set([16, vy, 0]);
      let nearest = 9;
      run(e, beach, 3, () => { nearest = Math.min(nearest, Math.hypot(b.p[0] - wall.p[0], b.p[1] - wall.p[1], b.p[2] - wall.p[2])); });
      check(nearest > 0.35 && b.p[0] < 2, `pebble at 16 m/s bounces off a boulder: nearest ${f(nearest, 2)} m, ends at x ${f(b.p[0], 2)}, asleep ${b.asleep}`);
    }
  },

  async carry() {
    console.log('carry: step response of the arm (target jumps 0.5 m sideways)');
    for (const m of [1, 10, 40, 75]) {
      const { e, beach } = await scene({ moisture: 0.5 });
      const r = Math.cbrt((3 * m) / (4 * Math.PI * 2650));
      const b = stone(e, r * 0.93, 0, r, 0, 1, 0.7, m);
      run(e, beach, 1.2);
      const grip = { x: b.p[0], y: b.p[1] + r * 0.6, z: b.p[2] };
      check(e.grab(b, grip, 80), `grabbed ${f(b.mass, 1)} kg`);
      const lift: number[] = [], step: number[] = [];
      let t90 = -1, over = 0, tilt = 0;
      for (let t = 0; t < 1.2; t += 1 / 60) { e.carry.aim({ x: grip.x, y: 1.2, z: grip.z }, 0, 0); tick(e, beach); lift.push(b.p[1]); }
      const y0 = lift[lift.length - 1];
      for (let t = 0; t < 1.5; t += 1 / 60) {
        e.carry.aim({ x: grip.x + 0.5, y: 1.2, z: grip.z }, 0, 0); tick(e, beach); step.push(b.p[0]);
        const s = (b.p[0] - grip.x) / 0.5;
        if (t90 < 0 && s > 0.9) t90 = t + 1 / 60;
        over = Math.max(over, s - 1);
        tilt = Math.max(tilt, Math.acos(Math.min(1, Math.abs(b.q[3]))) * 2);
      }
      const t90lift = lift.findIndex((y) => y > lift[0] + 0.9 * (y0 - lift[0])) / 60;
      console.log(`  ${f(b.mass, 1).padStart(5)} kg: lifted 90 % after ${f(t90lift, 2)} s, sideways 90 % after ${f(t90, 2)} s, overshoot ${f(over * 100, 1)} %, rest error ${f((b.p[0] - grip.x - 0.5) * 1000, 2)} mm, speed ${f(b.speed * 1000, 2)} mm/s, spin ${f(b.spinSpeed * 1000, 1)} mrad/s`);
      check(Math.abs(b.p[0] - grip.x - 0.5) < 0.01 && b.speed < 0.005, 'arrives and holds still');
      void tilt;
    }
    console.log('carry: too heavy to lift, dragged by a hand that walks backwards at 0.5 m/s');
    const { CARRY } = await import('../../src/physics/Carry.ts');
    const cases = [[0.24, 0.85, 0.5, 'moves'], [0.24, 0.6, 0.5, 'moves'], [0.255, 0.85, 0.5, 'moves'], [0.25, 0.85, 0.05, 'stuck'], [0.36, 0.8, 0.5, 'refused'], [0.6, 0.8, 0.5, 'refused']] as const;
    for (const [r, squash, moisture, expect] of cases) {
      const { e, beach } = await scene({ moisture });
      const b = stone(e, r, 0, r + 0.05, 0, 4, squash);
      run(e, beach, 2);
      const x0 = b.p[0], y0 = b.p[1];
      const point = { x: b.p[0] - 0.7 * r, y: b.p[1] + 0.5 * r, z: b.p[2] };
      const took = e.grab(b, point, CARRY.dragMass);
      const sand = moisture < 0.2 ? 'dry' : 'damp';
      if (expect === 'refused') {
        check(!took, `${f(b.mass, 0)} kg on ${sand} sand cannot be taken at all`);
        continue;
      }
      let highest = 0, t = 0;
      for (; t < 5 && e.carry.body; t += 1 / 60) {
        e.carry.aim({ x: point.x - Math.min(0.5 * t, 1.5), y: point.y + 0.2, z: point.z }, 0, 0);
        tick(e, beach);
        highest = Math.max(highest, b.p[1] - y0);
      }
      const moved = x0 - b.p[0];
      console.log(`  ${f(b.mass, 0)} kg on ${sand} sand: moved ${f(moved, 2)} m in ${f(t, 1)} s, centre rose at most ${f(highest * 100, 1)} cm, ${e.carry.body ? 'still held' : 'slipped out of the hands'}`);
      check(took && (expect === 'moves' ? moved > 0.8 && highest < 0.08 : moved < 0.1 && !e.carry.body), expect === 'moves' ? 'dragged or rolled slowly, never lifted' : 'does not move, the hands slip off');
    }
  },

  async god() {
    console.log('god: god mode lifts, carries and throws any loose stone, each with its own weight (target 1 m up, then 0.5 m sideways)');
    const { godThrow, throwLimitOf } = await import('../../src/physics/Carry.ts');
    const rise: number[] = [];
    for (const m of [60, 400, 2000, 15000]) {
      const { e, beach } = await scene({ moisture: 0.5 });
      const r = Math.cbrt((3 * m) / (4 * Math.PI * 2650));
      const b = stone(e, r * 0.93, 0, r, 0, 2, 0.7, m);
      run(e, beach, 1.2);
      const grip = { x: b.p[0], y: b.p[1] + r * 0.6, z: b.p[2] };
      e.carry.god = true;
      check(e.grab(b, grip, Infinity), `grabbed ${f(b.mass, 0)} kg`);
      const y = grip.y + 1;
      let lifted = -1, over = 0;
      for (let t = 0; t < 1.5; t += 1 / 60) {
        e.carry.aim({ x: grip.x, y, z: grip.z }, 0, 0);
        tick(e, beach);
        if (lifted < 0 && b.p[1] - (grip.y - r * 0.6) > 0.9) lifted = t;
        over = Math.max(over, b.p[1] + r * 0.6 - y);
      }
      for (let t = 0; t < 1.5; t += 1 / 60) { e.carry.aim({ x: grip.x + 0.5, y, z: grip.z }, 0, 0); tick(e, beach); }
      const error = Math.hypot(b.p[0] - grip.x - 0.5, b.p[1] + r * 0.6 - y);
      rise.push(lifted);
      console.log(`  ${f(b.mass, 0).padStart(5)} kg: rose 90 % after ${f(lifted, 2)} s, overshoot ${f(over * 1000, 0)} mm, rest error ${f(error * 1000, 1)} mm, speed ${f(b.speed * 1000, 2)} mm/s, ${e.carry.body ? 'held' : 'slipped out'}`);
      check(e.carry.body === b && lifted > 0 && lifted < 1.2 && error < 0.03 && b.speed < 0.05, 'lifted within a second, carried and held still');
      const v = throwLimitOf(m, true);
      e.letGo({ x: v, y: 0, z: 0 });
      const rim = Math.hypot(b.w[0], b.w[1], b.w[2]) * b.shape.meanRadius;
      run(e, beach, 3);
      console.log(`         thrown at ${f(v, 1)} m/s, turning ${f(rim, 2)} m/s at its rim, landed ${f(b.p[0] - grip.x, 2)} m away`);
      check(b.p[0] > grip.x + 0.5 && rim < 0.08 * v + 0.05, 'thrown, tumbling slowly for its size');
    }
    check(rise.every((t, k) => k === 0 || t >= rise[k - 1]), 'the heavier, the slower it follows the hand');
    check(Math.abs(godThrow(60) - throwLimitOf(4, false)) < 1e-9 && godThrow(1000) < 0.8 * godThrow(60) && godThrow(15000) > 4.5 && godThrow(15000) < godThrow(1000), `thrown slower the heavier: ${[60, 1000, 15000].map((m) => f(godThrow(m), 1)).join(', ')} m/s`);
  },

  async impact() {
    console.log('impact: a stone thrown down into damp sand at the fastest throw of god mode digs in with its weight and leaves its crater');
    const { throwLimitOf } = await import('../../src/physics/Carry.ts');
    const deep: number[] = [];
    for (const m of [60, 3000, 15000]) {
      const { e, beach } = await scene({ moisture: 0.5 });
      const r = Math.cbrt((3 * m) / (4 * Math.PI * 2650));
      const b = stone(e, r, 0, 3, 0, 3, 0.75, m);
      const v = throwLimitOf(m, true);
      // Let go 1.4 m above the sand, thrown down at 45 degrees.
      e.place(b, { x: 0, y: 1.4 - b.lowest(), z: 0 }, undefined, { x: v * 0.7, y: -v * 0.7, z: 0 });
      let deepest = 0, hit = 0, at = 0, thrown = 0;
      run(e, beach, 3, () => {
        for (const c of e.events.craters) if (c.body === b.id) thrown += c.volume;
        if (!at && b.contacts > 0) { at = b.p[0]; hit = Math.hypot(b.v[0], b.v[1]); }
        deepest = Math.max(deepest, -(b.p[1] + b.lowest()));
      });
      let crater = 0;
      for (let x = at - r; x < b.p[0] + r; x += 0.02) crater = Math.min(crater, beach.height(x, 0));
      deep.push(deepest / r);
      console.log(`  ${f(m, 0).padStart(5)} kg, r ${f(r, 2)} m: hit at ${f(hit, 1)} m/s, ${f(deepest * 100, 1)} cm deep (${f((deepest / r) * 100, 0)} % of its radius), crater ${f(-crater * 100, 1)} cm, throws out ${f(thrown * 1000, 0)} l of sand, moved on ${f(b.p[0] - at, 2)} m, ${b.asleep ? 'at rest' : 'still moving'}`);
      check(deepest > 0.25 * r && -crater > 0.2 * r, 'digs in and leaves its crater');
      check(m < 1000 || thrown > 0.05, 'a boulder throws sand out of its crater');
    }
    // Without god mode the strongest throw of the heaviest stone the hands lift throws no sand out: only grains fly.
    for (const m of [2, 10, 80]) {
      const { e, beach } = await scene({ moisture: 0.5 });
      const r = Math.cbrt((3 * m) / (4 * Math.PI * 2650));
      const b = stone(e, r, 0, 3, 0, 3, 0.75, m);
      const v = throwLimitOf(m, false);
      e.place(b, { x: 0, y: 1.4 - b.lowest(), z: 0 }, undefined, { x: v * 0.7, y: -v * 0.7, z: 0 });
      let thrown = 0;
      run(e, beach, 2, () => { for (const c of e.events.craters) thrown += c.volume; });
      check(thrown === 0, `${m} kg thrown at ${f(v, 1)} m/s throws no sand out of its print`);
    }
  },

  async loosen() {
    console.log('loosen: god mode takes a fixed boulder of the scene, set deep in the sand: loose, lifted out, carried, thrown, fixed again');
    for (const [size, sink] of [[0.5, 0.3], [1.35, 0.36], [2.8, 0.42]] as const) {
      const { e, beach } = await scene({ moisture: 0.5 });
      const shape = e.hull(stonePoints(size / 2, 5, 0.75));
      const r = shape.radius;
      const bottom = -size * sink;
      const surface = { vertices: shape.vertices, indices: shape.indices };
      const at = { x: 0, y: bottom - Math.min(...Array.from({ length: shape.vertices.length / 3 }, (_, i) => shape.vertices[3 * i + 1])), z: 0 };
      const b = e.add({ kind: 'rock', shape, position: at, fixed: true, surface, loosens: true });
      const wood = e.add({ kind: 'rock', shape, position: { x: 8, y: at.y, z: 0 }, fixed: true, surface });
      run(e, beach, 0.5);
      e.carry.god = true;
      check(!e.grab(b, { x: b.p[0], y: b.p[1], z: b.p[2] }, Infinity) && b.fixed, `${f(b.mass / 1000, 1)} t fixed: the hands alone do not take it`);
      check(!e.loosen(wood) && wood.fixed, 'a fixed body that does not loosen stays fixed');
      check(e.loosen(b) && !b.fixed && b.grabbable, 'set loose');
      const top = { x: b.p[0], y: b.p[1] + r * 0.5, z: b.p[2] };
      const y0 = b.p[1];
      // Out of the sand and 0.4 m above it.
      const lift = size * sink + 0.4;
      check(e.grab(b, top, Infinity), `grabbed ${f(b.mass / 1000, 1)} t, ${f(size, 2)} m`);
      let lifted = -1;
      for (let t = 0; t < 2; t += 1 / 60) {
        e.carry.aim({ x: top.x, y: top.y + lift, z: top.z }, 0, 0);
        tick(e, beach);
        if (lifted < 0 && b.p[1] - y0 > 0.9 * lift) lifted = t;
      }
      for (let t = 0; t < 1.5; t += 1 / 60) { e.carry.aim({ x: top.x + 1, y: top.y + lift, z: top.z }, 0, 0); tick(e, beach); }
      const error = Math.hypot(b.p[0] - top.x - 1, b.p[1] - y0 - lift);
      console.log(`  ${f(size, 2)} m, ${f(b.mass / 1000, 1).padStart(4)} t, ${f(sink * 100, 0)} % in the sand: rose ${f(lift, 2)} m, 90 % after ${f(lifted, 2)} s, error ${f(error * 1000, 0)} mm, ${e.carry.body ? 'held' : 'slipped out'}`);
      check(e.carry.body === b && lifted > 0 && lifted < 1 && error < 0.05, 'pulled out of the sand, lifted and carried');
      e.letGo({ x: 4, y: 2, z: 0 });
      run(e, beach, 3);
      check(b.p[0] > top.x + 2 && !b.fixed, `thrown, landed ${f(b.p[0] - top.x, 2)} m away`);
      e.place(b, at, b.home.slice(3, 7));
      e.fasten(b);
      run(e, beach, 0.5);
      check(b.fixed && !b.grabbable && Math.hypot(b.p[0] - at.x, b.p[1] - at.y) < 1e-6, 'fixed again where it stood');
    }
  },

  async ball() {
    console.log('ball: floats at the right depth, drains to the shore');
    const water = (x: number, _z: number, t: number): { level: number; fx: number; fz: number; rise: number } => ({ level: 0.05 * Math.sin(0.9 * x - 2 * t), fx: 0.15 * Math.sin(0.9 * x - 2 * t), fz: 0, rise: -0.1 * Math.cos(0.9 * x - 2 * t) });
    const { e, beach } = await scene({ height: () => -1.2, water });
    const { sphereShape } = await import('../../src/physics/hull.ts');
    const b = e.add({ kind: 'ball', shape: sphereShape(0.2, true), mass: 0.12, position: { x: 0, y: 1.2, z: 0 } });
    let worst = 0, sum = 0, n = 0;
    run(e, beach, 12, (t) => { if (t > 5) { const draft = water(b.p[0], 0, e.time).level - (b.p[1] - 0.2); sum += draft; n++; worst = Math.max(worst, Math.abs(draft - 0.0137)); } });
    const exact = 0.0137;
    console.log(`  draft ${f((sum / n) * 1000, 1)} mm (Archimedes ${f(exact * 1000, 1)} mm), largest deviation ${f(worst * 1000, 1)} mm, drifted ${f(b.p[0], 2)} m`);
    check(Math.abs(sum / n - exact) < 0.006, 'mean draft');
    check(worst < 0.03, 'follows the waves');
  },

  async roll() {
    console.log('roll: a ball on sand lies on top, rolls down firm sand, stays on dry sand');
    const { sphereShape } = await import('../../src/physics/hull.ts');
    for (const [name, moisture, slope, rolls] of [['wet, 1:9', 0.9, 0.11, true], ['dry, 1:9', 0.05, 0.11, false], ['wet, flat', 0.9, 0, false]] as const) {
      const { e, beach } = await scene({ height: (_x, z) => slope * z, moisture });
      const b = e.add({ kind: 'ball', shape: sphereShape(0.19, true), mass: 0.13, position: { x: 0, y: 0.6, z: 0 } });
      let deepest = 0;
      run(e, beach, 6, (t) => { if (t > 2) deepest = Math.max(deepest, 0.19 - (b.p[1] - slope * b.p[2]) / Math.hypot(1, slope)); });
      console.log(`  ${name}: went ${f(-b.p[2], 2)} m, speed ${f(b.speed, 2)} m/s, deepest ${f(deepest * 1000, 1)} mm in the sand, asleep ${b.asleep}`);
      check(rolls ? -b.p[2] > 1.5 : b.asleep && Math.abs(b.p[2]) < 0.4, rolls ? 'rolls' : 'stays');
      check(deepest < 0.008, 'lies on the sand');
    }
  },

  async wood() {
    console.log('wood: driftwood floats, half out of the water, and comes to rest on the shore');
    const sea = (_x: number, z: number, t: number): { level: number; fx: number; fz: number; rise: number } => ({ level: 0.06 * Math.sin(1.1 * z - 2.2 * t), fx: 0, fz: 0.25 * Math.sin(1.1 * z - 2.2 * t) + 0.08, rise: -0.132 * Math.cos(1.1 * z - 2.2 * t) });
    const { e, beach } = await scene({ height: (_x, z) => 0.11 * z - 0.9, water: sea });
    const points: number[] = [];
    for (let i = 0; i <= 8; i++) for (let k = 0; k < 8; k++) points.push(-0.45 + i * 0.1125, 0.06 * Math.cos(k * 0.785), 0.06 * Math.sin(k * 0.785));
    const b = e.add({ kind: 'wood', shape: e.hull(points), position: { x: 0, y: 0.5, z: 0 } });
    let part = 0, n = 0, tilt = 0;
    run(e, beach, 12, (t) => { if (t > 4) { part += b.submerged / b.shape.volume; n++; tilt = Math.max(tilt, Math.abs(b.r[3])); } });
    console.log(`  ${f(b.mass, 1)} kg, under water ${f((part / n) * 100, 0)} % (density ratio ${f((b.mass / b.shape.volume / 1025) * 100, 0)} %), steepest ${f((Math.asin(Math.min(1, tilt)) * 180) / Math.PI, 0)} deg, drifted ${f(b.p[2], 2)} m`);
    check(Math.abs(part / n - b.mass / b.shape.volume / 1025) < 0.06, 'draft');
    beach.water = (_x, z, t) => ({ ...sea(0, z, t), level: sea(0, z, t).level - Math.min(0.9, 0.12 * Math.max(0, t - 13)) });
    run(e, beach, 14);
    check(b.asleep, `rests after the water has gone, ${f((b.p[1] + b.lowest() - beach.height(b.p[0], b.p[2])) * 100, 1)} cm above the sand`);
  },

  async entry() {
    console.log('entry: stones hit the water');
    for (const [r, v] of [[0.03, 5], [0.1, 5], [0.2, 4], [0.65, 4]] as const) {
      const { e, beach } = await scene({ height: () => -Math.max(0.7, 2 * r), water: () => ({ level: 0, fx: 0, fz: 0, rise: 0 }) });
      const b = stone(e, r, 0, Math.max(0.5, 2 * r), 0);
      b.v.set([1.5, -v, 0]);
      let entries = 0, impulses = 0, drops = 0, floor = 0, after = 0, sounds = '';
      let outward = false, lifts = 0;
      run(e, beach, 4, (t) => {
        entries += e.events.entries.length;
        // Horizontal drag can follow the sinking stone. Only the entry starts a ring.
        for (const i of e.events.impulses) {
          if (i.radial) { impulses++; outward = i.radial > 0 && e.events.entries.length === 1; }
          if (i.lift) lifts++;
        }
        for (const s of e.events.sprays) drops += s.count;
        for (const i of e.events.impacts) { sounds += ` ${i.kind} ${f(i.energy, 2)}`; if (i.kind === 'rock-sand') floor = i.speed; }
        if (after === 0 && t > 0.2 && b.p[1] < -0.35) after = -b.v[1];
      });
      // Terminal velocity of a compact stone.
      const terminal = Math.sqrt((8 * r * 9.81 * (b.mass / b.shape.volume / 1025 - 1)) / (3 * 0.9));
      console.log(`  ${f(b.mass, 2)} kg at ${v} m/s: entries ${entries}, radial pushes ${impulses}, ${drops} drops, sinks at ${f(after, 2)} m/s (free fall in water about ${f(terminal, 2)}), reaches the bed with ${f(floor, 2)} m/s, asleep ${b.asleep},${sounds}`);
      check(impulses === 1 && outward && lifts === 0 && drops > 0, 'one outward push on entry, no water added or removed');
      check(entries === 1 && b.asleep && after < terminal * 1.5, 'one splash, then it sinks and rests');
    }
    {
      // Splashes drawn elsewhere: the entry is still reported and heard, but makes no drops or pushes here.
      const { e, beach } = await scene({ height: () => -0.7, water: () => ({ level: 0, fx: 0, fz: 0, rise: 0 }) });
      e.events.stoneSplashes = false;
      const b = stone(e, 0.1, 0, 0.5, 0);
      b.v.set([1.5, -5, 0]);
      let entries = 0, pushes = 0, drops = 0, splash = 0;
      run(e, beach, 2, () => {
        entries += e.events.entries.length; pushes += e.events.impulses.filter((i) => i.lift || i.radial).length;
        for (const s of e.events.sprays) drops += s.count;
        splash += e.events.impacts.filter((i) => i.kind === 'splash').length;
      });
      check(entries === 1 && pushes === 0 && drops === 0 && splash === 1, `stoneSplashes off: ${entries} entry, ${pushes} pushes, ${drops} drops, ${splash} splash sound`);
    }
  },

  async visitor() {
    console.log('visitor: slides along, steps up, pushes, kicks');
    const { e, beach } = await scene({ moisture: 0.5 });
    const block = (x: number, z: number, w: number, h: number): Rigid => e.add({ kind: 'rock', fixed: true, shape: e.hull([-w, 0, -w, w, 0, -w, -w, 0, w, w, 0, w, -w, h, -w, w, h, -w, -w, h, w, w, h, w]), position: { x, y: h / 2, z } });
    block(2, 0, 0.5, 1.2); // a wall
    block(0, 4, 0.5, 0.3); // a step
    block(-4, 8, 0.5, 0.55); // too high for a step
    // Wedges rising towards +z with a flat top behind the slope, placed by their own corner.
    const wedge = (x: number, z: number, angle: number, h: number): void => {
      const deep = h / Math.tan((angle * Math.PI) / 180);
      const shape = e.hull([-0.4, 0, 0, 0.4, 0, 0, -0.4, 0, deep + 0.6, 0.4, 0, deep + 0.6, -0.4, h, deep, 0.4, h, deep, -0.4, h, deep + 0.6, 0.4, h, deep + 0.6]);
      e.add({ kind: 'rock', fixed: true, shape, position: { x: x + shape.com.x, y: shape.com.y, z: z + shape.com.z } });
    };
    wedge(4, 8, 70, 1.1);
    wedge(8, 8, 35, 0.6);
    for (let i = 0; i < 4; i++) tick(e, beach);
    const walk = (from: { x: number; y: number; z: number }, vx: number, vz: number, seconds: number): { x: number; y: number; z: number; top: number; rise: number } => {
      const p = { ...from }; let top = 0, rise = 0;
      for (let t = 0; t < seconds; t += 1 / 60) {
        const d = e.visitor.move(p, { x: vx / 60, y: -p.y, z: vz / 60 }, 0.28, 1.8, 1 / 60);
        p.x += d.x; p.y = Math.max(0, p.y + d.y); p.z += d.z; top = Math.max(top, p.y); rise = Math.max(rise, d.y);
        tick(e, beach);
      }
      return { ...p, top, rise };
    };
    const a = walk({ x: 0, y: 0, z: 0.1 }, 1.5, 0, 2);
    check(a.x > 1.1 && a.x < 1.5 - 0.27, `stops at the wall: x ${f(a.x)}`);
    const c = walk({ x: 0, y: 0, z: -0.3 }, 1.5, 0.5, 4);
    check(c.x > 2.5, `slides past it at an angle: ends at x ${f(c.x, 2)} z ${f(c.z, 2)}`);
    const s = walk({ x: 0, y: 0, z: 2.5 }, 0, 1.5, 2);
    check(s.top > 0.3 && s.top < 0.33 && s.z > 5 && s.rise < 0.1, `walks over a 30 cm step: highest ${f(s.top)} m, at most ${f(s.rise * 100, 1)} cm up per frame, ends at z ${f(s.z, 2)}`);
    const high = walk({ x: -4, y: 0, z: 6 }, 0, 1.5, 2);
    check(high.top < 0.01 && high.z < 7.5 - 0.27, `stops at a 55 cm block: highest ${f(high.top)} m, z ${f(high.z, 2)}`);
    const steep = walk({ x: 4, y: 0, z: 6 }, 0, 1.5, 2);
    check(steep.top < 0.05 && steep.z < 8, `does not walk up a 70 degree face: highest ${f(steep.top)} m, z ${f(steep.z, 2)}`);
    const ramp = walk({ x: 8, y: 0, z: 6 }, 0, 1.5, 3);
    check(ramp.top > 0.58 && ramp.top < 0.63 && ramp.z > 9.7, `walks up a 35 degree ramp onto its 60 cm top: highest ${f(ramp.top)} m, ends at z ${f(ramp.z, 2)}`);
    const big = stone(e, 0.42, -4, 0.45, 0, 3, 1.25);
    run(e, beach, 1.5);
    const x0 = big.p[0];
    const leaning = walk({ x: -6, y: 0, z: 0 }, 1.5, 0, 3);
    check(Math.abs(big.p[0] - x0) < 0.1 && leaning.top < 0.05, `${f(big.mass, 0)} kg boulder, taller than a step: the visitor leans on it, it moves ${f(big.p[0] - x0, 3)} m`);
    const huge = stone(e, 0.75, -4, 0.6, 5, 4, 0.8);
    run(e, beach, 1.5);
    const x1 = huge.p[0];
    walk({ x: -6.5, y: 0, z: 5 }, 1.5, 0, 4);
    check(Math.abs(huge.p[0] - x1) < 0.1, `${f(huge.mass, 0)} kg boulder does not care: ${f(huge.p[0] - x1, 3)} m`);
    const { sphereShape } = await import('../../src/physics/hull.ts');
    const ball = e.add({ kind: 'ball', shape: sphereShape(0.19, true), mass: 0.13, position: { x: 4, y: 0.2, z: -4 } });
    run(e, beach, 1);
    walk({ x: 3, y: 0, z: -4 }, 1.5, 0, 1.2);
    check(ball.p[0] > 5 && Math.abs(ball.p[2] + 4) < 0.6, `ball kicked to x ${f(ball.p[0], 2)} z ${f(ball.p[2], 2)}, speed ${f(ball.speed, 2)} m/s`);
  },

  async walk() {
    console.log('walk: the Walker of the controls on rocks and stones');
    const { Walker } = await import('../../src/app/controls/Walker.ts');
    const { default: RAPIER } = await import('@dimforge/rapier3d-compat');
    const { GROUPS } = await import('../../src/physics/groups.ts');
    const slope = 0.02;
    const { e, beach } = await scene({ moisture: 0.5, height: (_x, z) => slope * z });
    const block = (x: number, z: number, w: number, h: number): Rigid => e.add({ kind: 'rock', fixed: true, shape: e.hull([-w, 0, -w, w, 0, -w, -w, 0, w, w, 0, w, -w, h, -w, w, h, -w, -w, h, w, w, h, w]), position: { x, y: slope * z + h / 2 - 0.02, z } });
    block(0, 4, 0.5, 0.32); // a step, 30 cm above the sand
    block(4, 4, 0.5, 0.57); // too high
    const loose = stone(e, 0.24, -4, 0.35, 4, 4, 0.85);
    run(e, beach, 2);
    const ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    const world: InteractionWorld = {
      pickBody(origin, direction, most) {
        ray.origin = origin; ray.dir = direction;
        const hit = e.world.castRay(ray, most, true, undefined, GROUPS.pick);
        const b = hit ? e.bodyOf(hit.collider.handle) : undefined;
        if (!hit || !b) return null;
        const t = hit.timeOfImpact;
        return { body: b.id, point: { x: origin.x + direction.x * t, y: origin.y + direction.y * t, z: origin.z + direction.z * t }, distance: t, mass: b.fixed ? Infinity : b.mass, radius: b.shape.meanRadius, grabbable: false };
      },
      pickGround: () => null,
      sample: (x, z) => { const sand = beach.height(x, z); return { level: sand, depth: 0, flowX: 0, flowZ: 0, sand, slopeX: 0, slopeZ: slope, moisture: 0.5, foam: 0, breaking: 0 }; },
      grab: () => false, hold: () => {}, release: () => {}, held: null, spawnBall: () => -1,
      moveVisitor: (from, d, radius, height) => e.visitor.move(from, d, radius, height, 1 / 60),
    };
    const input = { forward: 0, right: 0, up: 0, pace: 0, dolly: { x: 0, y: 0, z: 0 }, drift: { x: 0, y: 0, z: 0 }, carried: 0 };
    const walker = new Walker(world);
    // Walks towards +z; records the height of the eyes over the sand and the largest change per frame.
    // Also the slowest pace over a tenth of a second once under way: the controls stop for good
    // when a move comes back even slightly short, so a stall here means a stall in the app.
    const stroll = (x: number, z: number, forward: number, seconds: number): { x: number; z: number; over: number[]; jolt: number; stone: number; finite: boolean; slowest: number } => {
      walker.place({ x, y: 1.7 + slope * z, z }, 'walk');
      input.forward = forward;
      const over: number[] = [], track: number[] = [];
      let last = walker.eye.y, jolt = 0, stone = 0, finite = true;
      for (let t = 0; t < seconds; t += 1 / 60) {
        walker.update(1 / 60, Math.PI, 0, input);
        tick(e, beach);
        over.push(walker.eye.y - beach.height(walker.eye.x, walker.eye.z));
        track.push(walker.eye.z);
        jolt = Math.max(jolt, Math.abs(walker.eye.y - last));
        last = walker.eye.y;
        if (walker.onStone) stone++;
        finite &&= Number.isFinite(walker.eye.x + walker.eye.y + walker.eye.z);
      }
      let slowest = Infinity;
      for (let i = 36; i < track.length; i++) slowest = Math.min(slowest, (track[i] - track[i - 6]) * 10);
      return { x: walker.eye.x, z: walker.eye.z, over, jolt, stone: stone / 60, finite, slowest };
    };
    const up = stroll(0, 2, 1, 4);
    const top = Math.max(...up.over);
    check(up.finite && top > 1.9 && top < 2.06 && up.z > 6 && up.jolt < 0.06 && up.stone > 0.2 && up.slowest > 1.2, `over a 30 cm rock: eyes up to ${f(top, 2)} m over the sand, ${f(up.stone, 2)} s on the rock, largest change ${f(up.jolt * 100, 1)} cm per frame, never slower than ${f(up.slowest, 2)} m/s, ends at z ${f(up.z, 2)}`);
    const stand = stroll(0, 4, 0, 3);
    const late = stand.over.slice(60);
    const wobble = Math.max(...late) - Math.min(...late);
    check(stand.stone > 2.9 && Math.abs(late[late.length - 1] - 2.0) < 0.06 && wobble < 0.001, `stands on the rock: eyes ${f(late[late.length - 1], 3)} m over the sand, moving ${f(wobble * 1000, 2)} mm`);
    const wall = stroll(4, 2, 1, 3);
    check(Math.max(...wall.over) < 1.75 && wall.z < 3.5 - 0.27 && wall.z > 3, `stopped by a 55 cm rock at z ${f(wall.z, 2)}`);
    const x0 = loose.p[0], z0 = loose.p[2];
    const onto = stroll(-4, 2, 1, 4);
    check(onto.finite && Math.max(...onto.over) > 1.95 && onto.z > 5 && onto.slowest > 0.8, `over a loose ${f(loose.mass, 0)} kg stone: eyes up to ${f(Math.max(...onto.over), 2)} m, never slower than ${f(onto.slowest, 2)} m/s, the stone moved ${f(Math.hypot(loose.p[0] - x0, loose.p[2] - z0), 3)} m, ends at x ${f(onto.x, 2)} z ${f(onto.z, 2)}`);
  },

  async edge() {
    console.log('edge: nothing gets lost');
    const { e, beach } = await scene({ height: (_x, z) => Math.max(-3, 0.05 * z - 1), water: () => ({ level: 0, fx: 0, fz: 0, rise: 0 }) });
    const { sphereShape } = await import('../../src/physics/hull.ts');
    const s = stone(e, 0.08, 33, 2, 0);
    s.v.set([12, 4, 0]);
    const ball = e.add({ kind: 'ball', shape: sphereShape(0.19, true), mass: 0.13, position: { x: 0, y: 2, z: -33 } });
    ball.v.set([0, 4, -12]);
    const sick = stone(e, 0.1, 0, 1, 0);
    run(e, beach, 3);
    sick.v[0] = NaN;
    const warn = console.warn;
    let warnings = 0;
    console.warn = () => { warnings++; };
    run(e, beach, 3);
    sick.q[1] = NaN;
    run(e, beach, 3);
    sick.p[1] = 1e9;
    run(e, beach, 16);
    console.warn = warn;
    check(Math.abs(s.p[0]) < 35.5 && s.asleep, `stone thrown over the edge rests at x ${f(s.p[0], 2)}, y ${f(s.p[1], 2)}`);
    check(Math.abs(ball.p[2]) < 33 && Math.abs(ball.p[1]) < 0.4, `ball comes back: z ${f(ball.p[2], 2)}, y ${f(ball.p[1], 2)}`);
    check(warnings >= 3 && sick.asleep && Number.isFinite(sick.p[0] + sick.q[0]), `broken numbers are repaired: ${warnings} times, rests at y ${f(sick.p[1], 2)}`);
  },

  async throws() {
    console.log('throws: 240 random stones on bumpy sand of every kind');
    let s = 7;
    const random = (): number => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const times: number[] = [];
    let awake = 0, buried = 0, hanging = 0;
    for (let round = 0; round < 6; round++) {
      const { e, beach } = await scene({ size: 2048, moisture: [0.05, 0.5, 1][round % 3], looseness: round > 2 ? 0.6 : 0, height: (x, z) => 0.1 * z + 0.06 * Math.sin(x * 1.3) * Math.cos(z * 0.9) + 0.02 * Math.sin(x * 5 + z * 4) });
      const list: Rigid[] = [];
      for (let i = 0; i < 40; i++) {
        const r = 0.02 + 0.2 * random() ** 2;
        const x = (i % 8) * 2.2 - 8, z = Math.floor(i / 8) * 2.2 - 5;
        const b = stone(e, r, x, beach.height(x, z) + r + 1.5 * random(), z, i + 100 * round, 0.5 + 0.4 * random());
        const v = Math.min(12, 2.5 / Math.sqrt(r)) * random(), a = random() * 6.28;
        b.v.set([Math.cos(a) * v, -v * random(), Math.sin(a) * v]);
        b.w.set([6 * (random() - 0.5), 6 * (random() - 0.5), 6 * (random() - 0.5)]);
        list.push(b);
      }
      const slept = new Float64Array(40).fill(-1);
      run(e, beach, 7, (t) => list.forEach((b, i) => { if (!b.asleep) slept[i] = -1; else if (slept[i] < 0) slept[i] = t; }));
      list.forEach((b, i) => {
        if (slept[i] < 0) { awake++; return; }
        times.push(slept[i]);
        const low = b.p[1] + b.lowest();
        if (b.patch.free(b.p[0], b.p[2]) - low > 1.7 * b.shape.meanRadius) buried++;
        if (low - beach.height(b.p[0], b.p[2]) > 0.03 + 0.1 * b.shape.meanRadius) hanging++;
      });
    }
    times.sort((a, b) => a - b);
    console.log(`  asleep after ${f(times[times.length >> 1], 2)} s (median), ${f(times[Math.floor(times.length * 0.9)], 2)} s (90 %), ${f(times[times.length - 1], 2)} s (last); restless ${awake}, buried ${buried}, hanging in the air ${hanging}`);
    check(awake === 0 && hanging === 0 && buried <= 3, 'all come to rest on the sand');
  },

  async furrow() {
    console.log('furrow: a stone pressed into the sand by hand and dragged through it stays in');
    for (const [m, moisture] of [[0.3, 0.5], [3, 0.5], [10, 0.5], [25, 0.5], [10, 0.05]] as const) {
      const { e, beach } = await scene({ moisture });
      const r = Math.cbrt((3 * m) / (4 * Math.PI * 2650));
      const b = stone(e, r * 0.93, 0, r + 0.02, 0, 3, 0.75, m);
      run(e, beach, 1.5);
      const grip = { x: b.p[0], y: b.p[1] + 0.8 * r, z: b.p[2] };
      const rest = -(b.p[1] + b.lowest());
      e.grab(b, grip, 80);
      // The hand wants the lowest point half the stone's height below the undisturbed sand.
      const want = 0.5 * r;
      const y = grip.y - (b.p[1] + b.lowest()) - want;
      for (let t = 0; t < 1.5; t += 1 / 60) { e.carry.aim({ x: grip.x, y, z: grip.z }, 0, 0, want); tick(e, beach); }
      const pressed = -(b.p[1] + b.lowest());
      const depth: number[] = [];
      let t = 0;
      for (; t < 3 && e.carry.body; t += 1 / 60) {

        e.carry.aim({ x: grip.x + Math.min(0.5 * t, 1), y, z: grip.z }, 0, 0, want);
        tick(e, beach);
        if (t > 0.8) depth.push(-(b.p[1] + b.lowest()));
      }

      const least = Math.min(...depth), mean = depth.reduce((s, v) => s + v, 0) / Math.max(1, depth.length);
      console.log(`  ${f(b.mass, 1).padStart(5)} kg on ${moisture < 0.2 ? 'dry' : 'damp'} sand: rests ${f(rest * 100, 1)} cm deep, pressed ${f(pressed * 100, 1)} cm, dragged ${f(b.p[0] - grip.x, 2)} m at ${f(mean * 100, 1)} cm (least ${f(least * 100, 1)} cm) of ${f(want * 100, 1)} cm wanted, ${e.carry.body ? 'held' : 'slipped out'}`);
      check(e.carry.body !== null && b.p[0] - grip.x > 0.8 && least > 0.5 * want, 'stays in the sand and carves');
      e.letGo();
    }
  },

  async load() {
    console.log('load: 60 and 150 bodies');
    for (const [count, active] of [[60, 15], [150, 30]] as const) {
      const { e, beach } = await scene({ moisture: 0.6, size: 512, solidCell: 0.14 });
      const list: Rigid[] = [];
      for (let i = 0; i < count; i++) list.push(stone(e, 0.05 + 0.1 * ((i * 37) % 10) / 10, (i % 12) * 0.7 - 4, 0.3, Math.floor(i / 12) * 0.7 - 3, i));
      run(e, beach, 3);
      const times: number[] = [];
      for (let k = 0; k < 240; k++) {
        for (let i = 0; i < active; i++) { const b = list[(i * 4) % count]; e.wake(b); if (k % 60 === 0) { b.v[0] += 1.5; b.v[1] += 1.2; } }
        e.receive(beach);
        const t = performance.now();
        e.update(1 / 60);
        e.ask(beach);
        times.push(performance.now() - t);
        beach.frame(e);
      }
      times.sort((a, b) => a - b);
      console.log(`  ${count} bodies, ${active} active (awake ${e.awake}): min ${f(times[0])} median ${f(times[120])} p95 ${f(times[228])} ms per frame`);
      check(times[120] < 1.5, 'within budget');
    }
  },

  async recycle() {
    console.log('recycle: bodies taken out for good give their number and their solver body back');
    const { e, beach } = await scene({ moisture: 0.5 });
    const made = (n: number, from: number): Rigid[] => Array.from({ length: n }, (_, i) => stone(e, 0.08, ((from + i) % 8) * 0.4 - 1.6, 0.3, Math.floor((from + i) / 8) * 0.4 - 1, from + i));
    const first = made(40, 0);
    run(e, beach, 1);
    const solver = e.world.bodies.len();
    const gone = first.slice(10, 30);
    for (const b of gone) e.remove(b);
    e.remove(gone[0]);
    e.disable(gone[1]);
    e.place(gone[2], { x: 0, y: 1, z: 0 });
    check(e.count === 20 && e.world.bodies.len() === solver - 20, `20 of 40 taken out: ${e.count} bodies, ${e.world.bodies.len()} in Rapier (was ${solver})`);
    run(e, beach, 0.5);
    // Answers to the questions asked for the old bodies are still on their way: the new ones must not take them.
    const again = made(25, 40);
    const ids = new Set(gone.map((b) => b.id));
    check(again.slice(0, 20).every((b) => ids.has(b.id)) && again[20].id === 40, 'their numbers are given again, then new ones');
    check(again.every((b) => e.bodies[b.id] === b) && e.count === 45 && e.world.bodies.len() === solver + 5, `${e.count} bodies, ${e.world.bodies.len()} in Rapier`);
    run(e, beach, 4);
    const lying = again.every((b) => b.asleep && Math.abs(b.p[1] - beach.height(b.p[0], b.p[2])) < 0.1);
    check(lying, 'the new bodies land and sleep where they were put');
  },

  async crowd() {
    // What spawned stones cost the solver (src/app/spawn.ts): the beach's 80 loose stones, then N stones of the spawn
    // menu's six sizes, spread out or all in one heap, on a slope the swash runs over. CPU time of the solver per frame
    // (receive, update, ask), while they land and later, when the dry ones sleep and the swash keeps the others moving.
    console.log('crowd: spawned stones on a beach with swash (ms per frame: landing median/p95, later median/p95)');
    const sizes = [0.09, 0.17, 0.3, 0.5, 0.9, 1.3];
    const sea = (_x: number, z: number, t: number): { level: number; fx: number; fz: number; rise: number } =>
      ({ level: 0.08 * Math.sin(0.9 * z - 1.6 * t), fx: 0, fz: 0.35 * Math.sin(0.9 * z - 1.6 * t), rise: -0.115 * Math.cos(0.9 * z - 1.6 * t) });
    for (const heap of [false, true]) {
      for (const count of [0, 24, 50, 100, 150, 200]) {
        const { e, beach } = await scene({ height: (_x, z) => 0.08 * z - 0.6, water: sea, moisture: 0.6, size: 512, solidCell: 0.14 });
        // The scene's own loose stones: small, along the waterline, asleep before anything is spawned.
        for (let i = 0; i < 80; i++) stone(e, 0.02 + 0.13 * ((i * 37) % 10) / 10, (i % 16) * 1.1 - 9, 0, Math.floor(i / 16) * 1.4 + 3, 100 + i);
        run(e, beach, 4);
        const made: Rigid[] = [];
        const timed = (seconds: number): number[] => {
          const times: number[] = [];
          for (let t = 0; t < seconds; t += 1 / 60) {
            const t0 = performance.now();
            e.receive(beach); e.update(1 / 60); e.ask(beach);
            times.push(performance.now() - t0);
            beach.frame(e);
          }
          return times.sort((a, b) => a - b);
        };
        const landing: number[] = [];
        // A stone every 0.15 s, as fast as the menu can be clicked: spread over 8 x 6 m across the waterline, or onto
        // one spot 1.5 m wide.
        for (let i = 0; i < count; i++) {
          const size = sizes[i % 6], r = 0.4 * size;
          const x = heap ? 0.75 * Math.sin(i * 2.4) * Math.sqrt((i % 7) / 7) : ((i * 0.618) % 1) * 8 - 4;
          const z = heap ? 6 + 0.75 * Math.cos(i * 2.4) * Math.sqrt((i % 7) / 7) : ((i * 0.382) % 1) * 6 + 3.5;
          const top = made.reduce((y, b) => Math.hypot(b.p[0] - x, b.p[2] - z) < b.shape.radius + r ? Math.max(y, b.p[1] + b.shape.radius) : y, 0.08 * z - 0.6);
          made.push(stone(e, r, x, top + r + 0.15, z, 7 + i, 0.75));
          landing.push(...timed(0.15));
        }
        landing.push(...timed(2));
        landing.sort((a, b) => a - b);
        run(e, beach, 6);
        const later = timed(4);
        const q = (a: number[], p: number): number => a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : 0;
        console.log(`  ${heap ? 'heap  ' : 'spread'} ${String(count).padStart(3)} spawned: landing ${f(q(landing, 0.5))} / ${f(q(landing, 0.95))}, later ${f(q(later, 0.5))} / ${f(q(later, 0.95))}, awake later ${e.awake} of ${e.bodies.length}`);
      }
    }
  },
};

for (const [name, test] of Object.entries(tests)) if (only.length ? only.includes(name) : name !== 'walk' && name !== 'crowd') await test();
console.log(failed ? `${failed} checks failed` : 'all checks passed', `(step ${f(STEP * 1000, 2)} ms)`);
process.exit(failed ? 1 : 0);
