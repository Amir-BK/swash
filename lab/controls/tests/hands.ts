/** Grabbing, carrying, throwing, digging, stroking, splashing. */
import { Vector2, Vector3 } from 'three/webgpu';
import type { Vec3 } from '../../../src/app/contracts.ts';
import { WALL_HEIGHT, WALL_MOISTURE, WALL_PACKING } from '../../../src/sim/sand/law.ts';
import { Rig, uneven, type Pace } from '../rig.ts';
import type { Test } from '../tests.ts';

const FLAT = { flat: 1, waves: false, bodies: false, settings: { sway: 0 } } as const;
const PACES: [string, Pace][] = [['30 Hz', 30], ['60 Hz', 60], ['144 Hz', 144], ['uneven', uneven(5)]];

/** Screen position of a world point, worked out by three.js and not by the module under test. */
export function onScreen(rig: Rig, p: Vec3): [number, number] {
  rig.camera.updateMatrixWorld();
  rig.camera.updateProjectionMatrix();
  const v = new Vector3(p.x, p.y, p.z).project(rig.camera);
  return [((v.x + 1) / 2) * rig.width, ((1 - v.y) / 2) * rig.height];
}

function rayAt(rig: Rig, x: number, y: number): Vector3 {
  rig.camera.updateMatrixWorld();
  rig.camera.updateProjectionMatrix();
  const n = new Vector2((2 * x) / rig.width - 1, 1 - (2 * y) / rig.height);
  return new Vector3(n.x, n.y, 0.5).unproject(rig.camera).sub(rig.camera.position).normalize();
}

/** A stone of 14 kg two and a half metres ahead, the pointer on it. */
function withStone(radius = 0.11): Rig {
  const rig = new Rig({ ...FLAT, pitch: -25 });
  rig.world.add('sphere', radius, 0.2, -2.4);
  rig.run(0.05);
  const [x, y] = onScreen(rig, rig.world.bodies[0].p);
  rig.mouse('pointermove', x, y);
  rig.run(0.2);
  return rig;
}

const size = (v: Vec3): number => Math.hypot(v.x, v.y, v.z);

export const handTests: Test[] = [
  ['grab: the stone comes up and stays under the pointer', (c) => {
    const rig = withStone();
    c.yes('cursor offers to grab', rig.state.cursor.kind === 'grab' && rig.state.hover.grabbable);
    const [x, y] = onScreen(rig, rig.world.bodies[0].p);
    const before = rig.world.bodies[0].p.y;
    rig.press(0);
    rig.run(0.6);
    c.yes('carried', rig.state.carrying === 0 && rig.world.held === 0);
    c.within('lifted by m', rig.world.bodies[0].p.y - before, 0.1, 0.6);
    const off = (): number => { const [a, b] = onScreen(rig, rig.world.bodies[0].p); return Math.hypot(a - rig.state.cursor.x, b - rig.state.cursor.y); };
    c.within('middle of the stone to the pointer in px', off(), 0, 60);
    rig.path(0, 0.5, 250, (t) => [x - 500 * t, y - 300 * t]);
    rig.run(1);
    c.within('after moving it, in px', off(), 0, 70);
    // Looking around with the right button while the left one holds the stone.
    const face = rig.world.bodies[0].yaw - rig.state.yaw;
    const { x: ax, y: ay } = rig.state.cursor;
    rig.press(2);
    rig.path(0, 0.5, 250, (t) => [x - 250 + 900 * t, y - 150]);
    rig.run(0.55);
    const at = onScreen(rig, rig.world.bodies[0].p);
    c.within('turning the view takes the stone along, px on the screen', Math.hypot(at[0] - ax, at[1] - ay), 0, 90);
    c.yes('the view has turned', Math.abs(rig.state.yaw) > 0.8, `${(rig.state.yaw * 57.3).toFixed(0)} degrees`);
    rig.lift(2);
    rig.run(0.6);
    c.within('and shows the same face, degrees', Math.abs(rig.world.bodies[0].yaw - rig.state.yaw - face) * 57.3, 0, 2);
    rig.dispose();
  }],
  ['throw: leaves with the velocity of the hand at any frame rate', (c) => {
    for (const [speedX, speedY] of [[1400, 0], [0, -1500], [-900, -900]] as const) {
      const got = PACES.map(([name, pace]) => {
        const rig = withStone();
        const [x, y] = onScreen(rig, rig.world.bodies[0].p);
        rig.press(0);
        rig.run(0.5, pace);
        // The hand accelerates for 60 ms, then moves steadily and lets go in full motion.
        const s = (t: number): number => (t < 0.06 ? (t * t) / 0.12 : t - 0.03);
        rig.path(0, 0.2, 500, (t) => [x + speedX * s(t), y + speedY * s(t)]);
        rig.at(0.2005, () => rig.lift(0));
        rig.run(0.1995, pace);
        const { x: px, y: py } = rig.state.cursor;
        const d = new Vector3().copy(rig.camera.position).distanceTo(new Vector3(...Object.values(rig.world.bodies[0].p) as [number, number, number]));
        const a = rayAt(rig, px, py), b = rayAt(rig, px + speedX * 0.001, py + speedY * 0.001);
        const hand = b.sub(a).multiplyScalar(d / 0.001);
        rig.run(0.05, pace);
        const v = rig.world.thrown;
        c.yes(`${name}, ${speedX}/${speedY} px/s: thrown`, v !== null && rig.state.carrying === null);
        const right = v ? v.x : 0;
        if (speedX) c.near('... sideways in m/s, as fast as the hand', right, hand.x + Math.sign(hand.x) * 0, 0.12);
        if (speedY) c.within('... upwards and away in m/s', v ? Math.hypot(v.y, v.z) : 0, hand.length() * 1.05, hand.length() * 2);
        rig.dispose();
        return v ? size(v) : 0;
      });
      c.within(`speed ${got.map((v) => v.toFixed(2)).join(' / ')} m/s, spread in %`, (100 * (Math.max(...got) - Math.min(...got))) / got[0], 0, 6);
    }
  }],
  ['throw: a jittering hand and the jerk of the release do not matter', (c) => {
    const run = (noise: number, jerk: number): Vec3 => {
      const rig = withStone();
      const [x, y] = onScreen(rig, rig.world.bodies[0].p);
      rig.press(0);
      rig.run(0.5);
      let s = 5;
      const r = (): number => { s = (s * 16807) % 2147483647; return (s / 2147483647 - 0.5) * 2 * noise; };
      rig.path(0, 0.25, 125, (t) => [x + 1200 * t + r(), y + r()]);
      rig.at(0.252, () => rig.mouse('pointermove', x + 300 + jerk, y + jerk));
      rig.at(0.253, () => rig.lift(0));
      rig.run(0.4);
      const v = rig.world.thrown!;
      rig.dispose();
      return v;
    };
    const clean = run(0, 0), dirty = run(3, 9);
    c.near('speed with 3 px of noise and a jump of 9 px at the end', size(dirty), size(clean), 0.15);
    c.within('direction differs by degrees', Math.abs(Math.atan2(dirty.y, dirty.x) - Math.atan2(clean.y, clean.x)) * 57.3, 0, 9);
  }],
  ['put down: a hand that rests before letting go does not throw', (c) => {
    for (const pause of [0.09, 0.3]) {
      const rig = withStone();
      const [x, y] = onScreen(rig, rig.world.bodies[0].p);
      rig.press(0);
      rig.run(0.5);
      rig.path(0, 0.3, 250, (t) => [x + 700 * t, y]);
      rig.at(0.3 + pause, () => rig.lift(0));
      rig.run(0.6 + pause);
      c.yes(`rest of ${pause * 1000} ms`, rig.world.thrown === null && rig.world.held === null);
      rig.dispose();
    }
  }],
  ['throw: turning the view throws as well', (c) => {
    const rig = withStone();
    const [x, y] = onScreen(rig, rig.world.bodies[0].p);
    rig.press(0);
    rig.run(0.5);
    rig.press(2);
    rig.path(0, 0.3, 500, (t) => [x - 1200 * t, y]);
    rig.at(0.3005, () => rig.lift(0));
    rig.run(0.5);
    const v = rig.world.thrown;
    // 1200 px/s turn the view with 2.52 rad/s, about 2 m away that is 4.6 m/s plus the swing forward.
    c.within('speed in m/s', v ? size(v) : 0, 3.6, 7);
    rig.dispose();
  }],
  ['charge: hold the throw key, the longer the faster', (c) => {
    const throwAfter = (seconds: number, mass = 0.11): Vec3 => {
      const rig = withStone(mass);
      rig.press(0);
      rig.run(0.05);
      rig.lift(0);
      rig.run(0.5);
      c.yes('a click keeps the stone in the hand', rig.state.carrying === 0);
      rig.hold('KeyG', 0, seconds);
      rig.run(seconds + 0.05);
      const v = rig.world.thrown!;
      c.yes('the visitor did not jump', Math.abs(rig.last.y - 2.7) < 0.01);
      rig.dispose();
      return v;
    };
    const short = throwAfter(0.15, 0.06), middle = throwAfter(0.5, 0.06), long = throwAfter(1.5, 0.06), stone = throwAfter(1.5), heavy = throwAfter(1.5, 0.18);
    c.within('2.4 kg, tap, m/s', size(short), 2.5, 4.5);
    c.within('2.4 kg, half a second, m/s', size(middle), 7, 11);
    c.near('2.4 kg, full power, m/s', size(long), Math.sqrt(520 / 3.3), 0.01);
    c.near('15 kg, full power, m/s', size(stone), Math.sqrt(520 / 15.7), 0.01);
    c.near('65 kg, full power, m/s', size(heavy), Math.sqrt(520 / 65.6), 0.01);
    c.yes('away from the visitor', long.z < -6);
  }],
  ['flying with a stone in the hand: Space rises, C sinks, Q and E only turn it, nothing is thrown', (c) => {
    const rig = withStone();
    rig.press(0);
    rig.run(0.06);
    rig.lift(0);
    rig.run(0.5);
    rig.hold('KeyF', 0, 0.1);
    rig.run(1);
    c.yes('flying, the stone in the hand', rig.last.mode === 'fly' && rig.state.carrying === 0);
    const low = rig.last.y;
    rig.hold('Space', 0, 1.5);
    // Up to the top of the climb, where the flight has come to rest.
    rig.run(4);
    const high = rig.last.y;
    c.within('Space carries the visitor up by m', high - low, 1, 20);
    c.yes('the stone is still in the hand', rig.state.carrying === 0 && rig.world.thrown === null);
    const yaw = rig.world.bodies[0].yaw;
    rig.hold('KeyE', 0, 0.5);
    rig.run(1);
    c.within('E turns the stone, degrees', Math.abs(yaw - rig.world.bodies[0].yaw) * 57.3, 20, 90);
    c.within('and leaves the height alone, m', Math.abs(rig.last.y - high), 0, 0.05);
    rig.hold('KeyC', 0, 1);
    rig.run(1.5);
    c.yes('C brings the visitor down again', rig.last.y < high - 0.5, `${high.toFixed(2)} -> ${rig.last.y.toFixed(2)}`);
    c.yes('still carrying', rig.state.carrying === 0 && rig.world.thrown === null);
    rig.hold('KeyG', 0, 0.2);
    rig.run(0.4);
    c.yes('G throws it', rig.world.thrown !== null);
    rig.dispose();
  }],
  ['the wheel presses a stone on the sand into it, and back out', (c) => {
    const rig = withStone();
    const [x, y] = onScreen(rig, rig.world.bodies[0].p);
    rig.press(0);
    rig.run(0.06);
    rig.lift(0);
    rig.run(0.5);
    // Away until it sits on the sand, then further: into it.
    for (let i = 0; i < 12; i++) { rig.wheel(-100); rig.run(0.05); }
    rig.run(0.4);
    const deep = rig.world.press;
    c.within('pressed in by the wheel, share of the radius', deep / 0.11, 0.5, 0.81);
    rig.path(0, 0.5, 250, (t) => [x + 300 * t, y + 40 * t]);
    rig.run(0.3);
    c.yes('stays pressed in while it is dragged', rig.world.press === deep && rig.state.carrying === 0);
    for (let i = 0; i < 12; i++) { rig.wheel(100); rig.run(0.05); }
    rig.run(0.4);
    c.yes('the wheel back lifts it out', rig.world.press === 0 && rig.state.carrying === 0, `press ${rig.world.press.toFixed(3)}`);
  }],
  ['carry without holding the button: click takes, click puts down', (c) => {
    const rig = withStone();
    const [x, y] = onScreen(rig, rig.world.bodies[0].p);
    rig.press(0);
    rig.run(0.06);
    rig.lift(0);
    rig.run(0.5);
    rig.path(0, 0.4, 250, (t) => [x + 600 * t, y - 200 * t]);
    rig.run(0.8);
    c.yes('follows', rig.state.carrying === 0 && rig.world.bodies[0].p.x > 0.4, `x ${rig.world.bodies[0].p.x.toFixed(2)}`);
    const d = rig.state.cursor.radius;
    rig.wheel(-300);
    rig.run(0.5);
    c.yes('the wheel pushes it away and leaves the visitor alone', rig.last.z === 0 && d > 0);
    const away = Math.hypot(rig.world.bodies[0].p.x, rig.world.bodies[0].p.y - 2.7, rig.world.bodies[0].p.z);
    c.within('distance now in m', away, 2.3, 4);
    const yaw = rig.world.bodies[0].yaw;
    rig.hold('KeyE', 0, 0.5);
    rig.run(0.9);
    c.within('E turns it to the right by degrees', (yaw - rig.world.bodies[0].yaw) * 57.3, 40, 65);
    rig.hold('KeyR', 0, 0.1);
    rig.run(0.9);
    c.near('R tips it by a quarter', Math.abs(rig.world.bodies[0].pitch) * 57.3, 90, 0.02);
    rig.press(0);
    rig.run(0.08);
    rig.lift(0);
    rig.run(0.1);
    c.yes('the second click puts it down', rig.state.carrying === null && rig.world.thrown === null);
    rig.dispose();
  }],
  ['heavy stones stay where they are', (c) => {
    const rig = withStone(0.4);
    c.yes('cursor says so beforehand', rig.state.cursor.kind === 'heavy', rig.state.cursor.kind);
    rig.press(0);
    rig.run(0.3);
    c.yes('nothing in the hand', rig.state.carrying === null && rig.brushes.length === 0);
    rig.lift(0);
    rig.run(0.1);
    rig.dispose();
  }],
  ['drag: a stone too heavy to lift says so and comes along on the ground', (c) => {
    const rig = withStone(0.21);
    const stone = rig.world.bodies[0];
    c.yes('cursor offers to drag it, not to lift it', rig.state.cursor.kind === 'drag' && rig.state.hover.grabbable, `${rig.state.cursor.kind}, ${stone.mass.toFixed(0)} kg`);
    const [x, y] = onScreen(rig, stone.p);
    const from = { ...stone.p };
    rig.press(0);
    rig.run(0.2);
    c.yes('in the hand, the cursor hauls', rig.state.carrying === 0 && rig.state.cursor.kind === 'haul', rig.state.cursor.kind);
    rig.path(0, 0.6, 250, (t) => [x, y + 300 * t]);
    rig.run(1.2);
    c.within('pulled towards the visitor by m', stone.p.z - from.z, 0.3, 2);
    c.within('and stays on the ground, m above its bed', stone.p.y - (rig.world.height(stone.p.x, stone.p.z) + 0.72 * stone.half.y), -0.005, 0.005);
    c.within('no strain while it follows', rig.state.cursor.strain, 0, 0.1);
    rig.run(0.3);
    rig.lift(0);
    rig.run(0.2);
    c.yes('letting go puts it down', rig.state.carrying === null && rig.world.thrown === null);
    rig.dispose();
  }],
  ['drag: a stuck stone strains the hands until it slips out of them', (c) => {
    const rig = withStone(0.21);
    const stone = rig.world.bodies[0];
    stone.stuck = true;
    const from = { ...stone.p };
    rig.press(0);
    rig.run(0.2);
    // The visitor walks backwards with the button held: the hand pulls, the stone does not come.
    rig.key('KeyS', true);
    let strain = 0, kind = '', t = 0;
    for (; t < 4 && rig.state.carrying === 0; t += 0.05) {
      rig.run(0.05);
      if (rig.state.cursor.strain > strain) { strain = rig.state.cursor.strain; kind = rig.state.cursor.kind; }
    }
    rig.key('KeyS', false);
    c.within('strain shown while it does not follow', strain, 0.8, 1);
    c.yes('... on the haul cursor', kind === 'haul', kind);
    c.yes('then it slips out of the hands', rig.state.carrying === null && rig.world.held === null, `after ${t.toFixed(2)} s`);
    const hands = (rig.controls as unknown as { hands: { refused: number } }).hands;
    c.within('and the cursor shakes for s', hands.refused, 0.3, 0.5);
    c.within('the stone has not moved, m', Math.hypot(stone.p.x - from.x, stone.p.z - from.z), 0, 1e-9);
    c.within('strain gone with it', rig.state.cursor.strain, 0, 0);
    rig.lift(0);
    rig.run(0.3);
    c.yes('the button that comes up afterwards throws nothing', rig.world.thrown === null && rig.state.carrying === null);
    rig.dispose();
  }],
  ['carry to the edge of the picture: the view turns after it', (c) => {
    const rig = withStone();
    const [x, y] = onScreen(rig, rig.world.bodies[0].p);
    rig.press(0);
    rig.run(0.3);
    rig.path(0, 0.5, 250, (t) => [x + ((1905 - x) * t) / 0.5, y]);
    rig.run(1.5);
    c.within('turned right by degrees', -rig.state.yaw * 57.3, 20, 90);
    rig.lift(0);
    rig.run(0.3);
    c.yes('letting go there does not throw', rig.world.thrown === null);
    rig.dispose();
  }],
  ['ball: click tosses, holding throws far', (c) => {
    const toss = (hold: number): number => {
      const rig = new Rig({ ...FLAT, pitch: 5 });
      rig.controls.setTool('ball');
      rig.mouse('pointermove', 960, 500);
      rig.run(0.2);
      c.yes('cursor', rig.state.cursor.kind === 'ball');
      rig.press(0);
      rig.run(hold);
      c.yes('in the hand', rig.state.carrying === 0);
      rig.lift(0);
      rig.run(0.05);
      const v = rig.world.thrown!;
      c.yes('only one ball', rig.world.bodies.length === 1);
      rig.dispose();
      return size(v);
    };
    c.within('click, m/s', toss(0.08), 5, 7);
    c.within('held for 1.4 s, m/s', toss(1.4), 13, 14.5);
  }],
  ['shovel: digs under the pointer, Alt heaps up (Shift only runs), the wheel sets the size', (c) => {
    const depth = PACES.map(([, pace]) => {
      const rig = new Rig({ ...FLAT, pitch: -35 });
      rig.hold('Digit2', 0, 0.05);
      rig.mouse('pointermove', 960, 600);
      rig.run(0.3, pace);
      rig.press(0);
      rig.run(1, pace);
      rig.lift(0);
      rig.run(0.2, pace);
      const { x, z } = rig.brushes[rig.brushes.length - 1];
      const hole = 1 - rig.world.height(x, z);
      rig.dispose();
      return hole;
    });
    c.within(`hole after one second ${depth.map((d) => d.toFixed(3)).join(' / ')} m`, depth[1], 0.3, 0.45);
    c.within('spread over frame rates in %', (100 * (Math.max(...depth) - Math.min(...depth))) / depth[1], 0, 6);
    const rig = new Rig({ ...FLAT, pitch: -35 });
    rig.controls.setTool('shovel');
    rig.mouse('pointermove', 960, 600);
    rig.run(0.3);
    c.yes('cursor', rig.state.cursor.kind === 'dig');
    rig.key('ShiftLeft', true);
    rig.run(0.1);
    c.yes('Shift runs and leaves the shovel digging', rig.state.cursor.kind === 'dig');
    rig.key('ShiftLeft', false);
    rig.key('AltLeft', true);
    rig.run(0.1);
    c.yes('cursor with Alt', rig.state.cursor.kind === 'pour');
    rig.press(0);
    rig.run(0.5);
    c.yes('heaps up', rig.brushes.length > 20 && rig.brushes.every((b) => b.mode === 'pour'));
    const before = rig.state.cursor.radius;
    rig.wheel(-100);
    rig.run(0.2);
    c.near('wheel while working: larger by', rig.state.cursor.radius / before, Math.exp(0.16), 0.01);
    rig.lift(0);
    rig.key('AltLeft', false);
    rig.key('Digit2', true);
    rig.wheel(200);
    rig.run(0.2);
    rig.key('Digit2', false);
    c.near('wheel with the tool key: smaller by', rig.state.cursor.radius / before, Math.exp(-0.16), 0.01);
    c.yes('the visitor has not moved', rig.last.z === 0);
    c.yes('digging can be heard about four times a second', rig.sounds.filter((s) => s.kind === 'pour').length >= 2);
    rig.dispose();
  }],
  ['shovel: the dug sand is gone, a hole and no heap beside it', (c) => {
    const rig = new Rig({ ...FLAT, pitch: -35 });
    rig.controls.setTool('shovel');
    rig.mouse('pointermove', 960, 600);
    rig.run(0.3);
    rig.press(0);
    rig.run(3);
    rig.lift(0);
    rig.run(1);
    const dug = rig.brushes.filter((b) => b.mode === 'dig');
    c.yes('digs', dug.length > 100);
    c.yes('lays nothing down anywhere', rig.brushes.every((b) => b.mode === 'dig') && rig.lumps.length === 0);
    c.yes('nothing flies out of the hole', !rig.sprays.some((s) => s.kind === 'sheaf' || (s.kind === 'sand' && s.direction.y > 0.2)));
    c.within('scoops heard in 3 s', rig.sounds.filter((s) => s.kind === 'dig').length, 5, 8);
    c.yes('no heap lands with a pat', !rig.sounds.some((s) => s.kind === 'pat'));
    const hole = dug[dug.length - 1];
    let highest = 0;
    for (let k = 0; k < 16; k++) for (const d of [0.5, 0.8, 1.2]) highest = Math.max(highest, rig.world.height(hole.x + d * Math.cos(k * 0.39), hole.z + d * Math.sin(k * 0.39)) - 1);
    c.within('highest ground 0.5 to 1.2 m around the hole, m above the beach', highest, -0.001, 0.001);
    rig.dispose();
  }],
  ['heap up: pours under the pointer, Alt takes away', (c) => {
    const rig = new Rig({ ...FLAT, pitch: -35 });
    rig.key('Digit3', true);
    rig.key('Digit3', false);
    rig.mouse('pointermove', 960, 600);
    rig.run(0.3);
    c.yes('cursor', rig.state.cursor.kind === 'pour');
    rig.press(0);
    rig.run(0.5);
    rig.lift(0);
    rig.run(0.4);
    c.yes('pours', rig.brushes.length > 20 && rig.brushes.every((b) => b.mode === 'pour'));
    const poured = rig.brushes.length;
    rig.key('AltLeft', true);
    rig.run(0.1);
    c.yes('cursor with Alt', rig.state.cursor.kind === 'dig');
    rig.press(0);
    rig.run(0.5);
    rig.lift(0);
    rig.key('AltLeft', false);
    c.yes('with Alt it takes away', rig.brushes.length - poured > 20 && rig.brushes.slice(poured).every((b) => b.mode === 'dig'));
    rig.dispose();
  }],
  ['brush size: the wheel sets it while the ring lies on the sand, without a press; at the sky it zooms', (c) => {
    const rig = new Rig({ ...FLAT, pitch: -35 });
    rig.controls.setTool('shovel');
    rig.mouse('pointermove', 960, 600);
    rig.run(0.3);
    const before = rig.state.cursor.radius;
    const fov = rig.camera.fov;
    rig.wheel(-100);
    rig.run(0.2);
    c.near('one notch up, larger by', rig.state.cursor.radius / before, Math.exp(0.16), 0.01);
    c.yes('no zoom meanwhile', Math.abs(rig.camera.fov - fov) < 1e-6);
    c.yes('nothing dug', rig.brushes.length === 0);
    rig.key('BracketLeft', true);
    rig.run(0.5);
    rig.key('BracketLeft', false);
    rig.run(0.1);
    c.yes('[ makes it smaller', rig.state.cursor.radius < before);
    rig.controls.setTool('stick');
    rig.run(0.1);
    const stick = rig.state.cursor.radius;
    rig.wheel(100);
    rig.run(0.2);
    c.near('the stick too, one notch down', rig.state.cursor.radius / stick, Math.exp(-0.16), 0.01);
    rig.controls.setTool('shovel');
    rig.mouse('pointermove', 960, 40);
    rig.run(0.3);
    const size = rig.state.cursor.radius;
    rig.wheel(-100);
    rig.run(1.2);
    c.yes('pointed at the sky the wheel zooms', rig.camera.fov < fov - 1);
    c.yes('and leaves the size', rig.state.cursor.radius === size);
    rig.dispose();
  }],
  ['wall: drawn along the pointer, pieces of firm damp sand pop up', (c) => {
    const rig = new Rig({ ...FLAT, pitch: -35 });
    rig.key('Digit7', true);
    rig.key('Digit7', false);
    rig.mouse('pointermove', 760, 620);
    rig.run(0.3);
    c.yes('key 7 picks the wall', rig.state.tool === 'wall');
    c.yes('cursor', rig.state.cursor.kind === 'wall');
    const radius = rig.state.cursor.radius;
    rig.press(0);
    rig.path(0, 1, 60, (t) => [760 + 400 * t, 620]);
    rig.run(1.2);
    rig.lift(0);
    rig.run(0.3);
    const { lumps } = rig;
    const first = lumps[0], last = lumps[lumps.length - 1];
    const length = Math.hypot(last.x - first.x, last.z - first.z);
    c.within('length of the wall, m', length, 0.5, 2.5);
    const pieces = new Set(lumps.map((l) => `${l.x.toFixed(4)},${l.z.toFixed(4)}`)).size;
    c.within('pieces per radius of length', pieces / (length / radius), 0.9, 1.3);
    c.yes('every piece is firm and damp', lumps.every((l) => l.packing === WALL_PACKING && (l.moisture ?? 0) >= WALL_MOISTURE));
    c.yes('every piece stands 2 x WALL_HEIGHT x radius high', lumps.every((l) => Math.abs((l.rounding ?? 0) - 2 * WALL_HEIGHT * radius) < 1e-6));
    c.yes('later pieces run along the line', lumps.slice(3).every((l) => Math.abs(l.headingX ?? 0) > 0.95));
    c.yes('no brush: the wall adds and digs nothing', rig.brushes.length === 0);
    c.yes('popping up can be heard', rig.sounds.filter((s) => s.kind === 'pat').length >= 4);
    const count = lumps.length;
    rig.run(1);
    c.yes('nothing rises once the button is up', rig.lumps.length === count);
    rig.dispose();
  }],
  ['shovel: a click is one whole scoop, however short', (c) => {
    const depths = PACES.map(([, pace]) => [0.03, 0.12].map((press) => {
      const rig = new Rig({ ...FLAT, pitch: -35 });
      rig.controls.setTool('shovel');
      rig.mouse('pointermove', 960, 600);
      rig.run(0.2, pace);
      rig.press(0);
      rig.at(press, () => rig.lift(0));
      rig.run(1, pace);
      const { x, z } = rig.brushes[0];
      const depth = 1 - rig.world.height(x, z);
      rig.dispose();
      return depth;
    })).flat();
    c.within(`depth ${depths.map((d) => d.toFixed(3)).join(' / ')} m`, depths[2], 0.08, 0.13);
    c.within('spread over frame rates and clicks in %', (100 * (Math.max(...depths) - Math.min(...depths))) / depths[2], 0, 12);
  }],
  ['strokes have no gaps, even with fast hands and few frames', (c) => {
    const rig = new Rig({ ...FLAT, pitch: -35 });
    rig.controls.setTool('stick');
    rig.mouse('pointermove', 500, 700);
    rig.run(0.3, 30);
    rig.press(0);
    rig.path(0, 0.5, 125, (t) => [500 + 1800 * t, 700]);
    rig.run(0.7, 30);
    rig.lift(0);
    let gap = 0;
    for (let i = 1; i < rig.brushes.length; i++) {
      const a = rig.brushes[i - 1], b = rig.brushes[i];
      gap = Math.max(gap, Math.hypot(b.x - (b.dx ?? 0) - a.x, b.z - (b.dz ?? 0) - a.z));
    }
    c.within('largest gap between two pieces of a groove in m', gap, 0, 1e-6);
    c.yes('grooves', rig.brushes.every((b) => b.mode === 'groove' && b.radius < 0.05));
    rig.dispose();
  }],
  ['hand in the water: splash, push, drops, sounds', (c) => {
    const rig = new Rig({ flat: -0.3, waves: false, bodies: false, pitch: -30, eye: [0, 1.4, 0], settings: { sway: 0 } });
    rig.mouse('pointermove', 900, 600);
    rig.run(0.3);
    c.yes('cursor', rig.state.cursor.kind === 'stir', rig.state.cursor.kind);
    rig.press(0);
    rig.run(0.05);
    c.yes('entry splashes', rig.sprays.length === 1 && rig.sounds.some((s) => s.kind === 'splash'));
    const n = rig.impulses.length;
    rig.path(0, 0.6, 250, (t) => [900 + 1500 * t, 600]);
    rig.run(0.6);
    const pushes = rig.impulses.slice(n);
    const total = pushes.reduce((s, i) => s + (i.pushX ?? 0), 0);
    c.yes('one push per frame', pushes.length >= 30 && pushes.length <= 38, String(pushes.length));
    c.within('together in m/s, to the right', total, 2, 18);
    c.yes('drops fly', rig.sprays.length > 2);
    rig.lift(0);
    rig.run(0.1);
    c.yes('drips when it comes out', rig.sprays[rig.sprays.length - 1].kind === 'drip');
    c.yes('never touches the sand', rig.brushes.length === 0);
    rig.dispose();
  }],
  ['stone under water: picked where it is seen', (c) => {
    const rig = new Rig({ flat: -0.6, waves: false, bodies: false, pitch: -35, eye: [0, 1.1, 0], settings: { sway: 0 } });
    rig.world.add('sphere', 0.1, 0.1, -2.2);
    rig.run(0.05);
    // Where the renderer shows it: the straight line to the stone is raised by refraction.
    const p = rig.world.bodies[0].p;
    let best = [0, 0, 1e9];
    for (let y = 300; y < 900; y += 2) {
      const r = rayAt(rig, 960, y);
      const t = -rig.camera.position.y / r.y;
      const s = { x: rig.camera.position.x + r.x * t, z: rig.camera.position.z + r.z * t };
      const eta = 1 / 1.333, down = Math.sqrt(1 - eta * eta * (1 - r.y * r.y)), k = -p.y / Math.max(down, 0.25);
      const miss = Math.abs(s.z + r.z * eta * k - p.z);
      if (miss < best[2]) best = [s.x, y, miss];
    }
    const straight = onScreen(rig, p);
    const x = straight[0];
    rig.mouse('pointermove', x, best[1]);
    rig.run(0.2);
    c.note(`seen at ${best[1]} px, straight line at ${straight[1].toFixed(0)} px`);
    c.yes('grab where it is seen', rig.state.cursor.kind === 'grab', rig.state.cursor.kind);
    rig.press(0);
    rig.run(0.5);
    c.yes('lifted', rig.state.carrying === 0);
    rig.lift(0);
    rig.run(0.1);
    rig.dispose();
  }],
];
