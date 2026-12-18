/**
 * The bucket: brisk in the hands, scoops and pours in time, is set down and taken back. With a mouse it is held
 * ahead in the direction of the pointer, as far as the wheel says; the tests that aim at a spot set that distance.
 */
import type { Bucket } from '../../../src/app/controls/Bucket.ts';
import { CAPACITY, PAIL } from '../../../src/app/controls/Bucket.ts';
import { Rig, uneven } from '../rig.ts';
import type { Test } from '../tests.ts';
import { onScreen } from './hands.ts';
import { fakePad } from './robust.ts';

/** Dry sand a metre above the sea, and water 15 cm deep: the visitor stands above it. */
const DRY = { flat: 1, waves: false, bodies: false, settings: { sway: 0 } } as const;
const WET = { flat: -0.15, waves: false, bodies: false, eye: [0, 1.4, 0] as [number, number, number], settings: { sway: 0 } } as const;
const SCOOP = 0.8 * CAPACITY;

type Spot = { point: { x: number; y: number; z: number } };
const handsOf = (rig: Rig) => (rig.controls as unknown as { hands: { bucket: Bucket; bucketAhead: number; ahead: Spot } }).hands;
const bucketOf = (rig: Rig): Bucket => handsOf(rig).bucket;
/** Where the bucket in the hands is held over: ahead, in the direction of the pointer, as far as the wheel says. */
const aheadOf = (rig: Rig): { x: number; y: number; z: number } => handsOf(rig).ahead.point;
/** Holds the bucket as far ahead as `p` lies, so that the pointer aimed at `p` brings it over `p`. */
const reachTo = (rig: Rig, p: { x: number; z: number }): void => {
  handsOf(rig).bucketAhead = Math.hypot(p.x - rig.camera.position.x, p.z - rig.camera.position.z);
};
const flatTo = (a: { x: number; z: number }, b: { x: number; z: number }): number => Math.hypot(a.x - b.x, a.z - b.z);
const bottomOf = (b: Bucket): { x: number; y: number; z: number } => {
  const { top, axis } = b.pose;
  return { x: top.x - axis.x * PAIL.height, y: top.y - axis.y * PAIL.height, z: top.z - axis.z * PAIL.height };
};

/** The bucket in the hands over dry sand, the pointer at (x, y). */
function holding(x = 960, y = 640, water = 0): { rig: Rig; b: Bucket } {
  const rig = new Rig({ ...DRY, pitch: -35 });
  rig.controls.setTool('bucket');
  rig.mouse('pointermove', x, y);
  rig.run(0.8);
  const b = bucketOf(rig);
  b.water = water;
  rig.run(0.3);
  return { rig, b };
}

/** A key pressed briefly, then `after` seconds of frames. */
function tap(rig: Rig, code: string, after = 0.6): void {
  rig.key(code, true);
  rig.run(0.05);
  rig.key(code, false);
  rig.run(after);
}

/** Steps frame by frame until `done` holds; seconds it took, or Infinity. */
function until(rig: Rig, seconds: number, done: () => boolean, pace = 60): number {
  for (let t = 0; t < seconds; t += 1 / pace) {
    rig.run(1 / pace, pace);
    if (done()) return t + 1 / pace;
  }
  return Infinity;
}

export const bucketTests: Test[] = [
  ['bucket: follows the pointer briskly, at any frame rate, and swinging keeps its water', (c) => {
    for (const [name, pace] of [['60 Hz', 60], ['uneven', uneven(3)]] as const) {
      const { rig, b } = holding(760, 640);
      const from = { ...b.pose.top };
      rig.mouse('pointermove', 1160, 640);
      let t = 0;
      let settled = Infinity;
      while (t < 1.2) {
        const dt = typeof pace === 'number' ? 1 / pace : pace();
        rig.run(dt, 1 / dt);
        t += dt;
        const off = flatTo(b.pose.top, aheadOf(rig));
        if (off < 0.05 && settled === Infinity) settled = t;
        if (off >= 0.05) settled = Infinity;
      }
      c.note(`moved ${flatTo(from, b.pose.top).toFixed(2)} m`);
      c.within(`${name}: seconds until it hangs within 5 cm above the new spot`, settled, 0.1, 0.35);
      rig.dispose();
    }
    const { rig, b } = holding(760, 640, SCOOP);
    // Quick sweeps back and forth, then hard jerks.
    rig.path(0, 1.2, 120, (t) => [960 + 200 * Math.sin((2 * Math.PI * t) / 0.6), 640]);
    rig.run(1.3);
    for (let i = 0; i < 4; i++) { rig.mouse('pointermove', i % 2 ? 760 : 1160, 640); rig.run(0.25); }
    rig.run(1);
    c.within('litres lost by sweeping and jerking it about', (SCOOP - b.water) * 1000, 0, 0.4);
    rig.dispose();
  }],
  ['bucket: held ahead, looking up and down does not move it to and fro; the wheel does', (c) => {
    const { rig, b } = holding(960, 640);
    const eye = rig.camera.position;
    const far = (): number => Math.hypot(b.pose.top.x - eye.x, b.pose.top.z - eye.z);
    const first = far();
    const stood = { ...eye };
    rig.mouse('pointermove', 960, 420);
    rig.run(0.6);
    c.within('metres it moved when the pointer went up the picture', Math.abs(far() - first), 0, 0.05);
    for (let i = 0; i < 4; i++) { rig.wheel(-100); rig.run(0.05); }
    rig.run(0.6);
    c.yes('the wheel away brings it further out', far() > first + 0.3, `${first.toFixed(2)} → ${far().toFixed(2)} m`);
    for (let i = 0; i < 30; i++) { rig.wheel(100); rig.run(0.02); }
    rig.run(0.6);
    c.within('the wheel back brings it in, no nearer than 0.7 m', handsOf(rig).bucketAhead, 0.7, 0.7001);
    c.within('and the visitor stays where they are, m', flatTo(rig.camera.position, stood), 0, 0.01);
    rig.dispose();
  }],
  ['bucket: scoops most of a bucketful in water a hand deep, and comes out upright', (c) => {
    const rig = new Rig({ ...WET, pitch: -30 });
    rig.controls.setTool('bucket');
    rig.mouse('pointermove', 960, 640);
    rig.run(0.8);
    const b = bucketOf(rig);
    c.yes('cursor offers to scoop', rig.state.cursor.kind === 'scoop', rig.state.cursor.kind);
    rig.press(0);
    const full = until(rig, 1.5, () => b.water >= 0.95 * SCOOP);
    c.within('seconds to 95 % of a scoop', full, 0.2, 0.8);
    rig.lift(0);
    const out = until(rig, 1, () => b.tilt < 0.12 && bottomOf(b).y - PAIL.bottom * Math.sin(b.tilt) > 0.005);
    c.within('seconds until upright and out of the water', out, 0.05, 0.45);
    c.within('litres in it', b.water * 1000, 0.9 * SCOOP * 1000, CAPACITY * 1000);
    c.yes('it was heard', rig.sounds.some((s) => s.kind === 'scoop'));
    rig.dispose();
  }],
  ['bucket: pours at once, five litres in two seconds, stops when let go', (c) => {
    const { rig, b } = holding(960, 640, SCOOP);
    rig.press(0);
    const first = until(rig, 1, () => b.poured > 2e-5);
    const five = until(rig, 2.5, () => b.poured >= 0.005);
    c.within('seconds until the water leaves the lip', first, 0, 0.2);
    c.within('seconds until five litres are out', first + five, 0.8, 2.0);
    rig.lift(0);
    rig.dispose();
    const again = holding(960, 640, SCOOP);
    again.rig.press(0);
    again.rig.run(0.7);
    again.rig.lift(0);
    again.rig.run(0.2);
    const poured = again.b.poured;
    again.rig.run(0.5);
    c.within('litres still poured from 0.2 s after letting go', (again.b.poured - poured) * 1000, 0, 0.03);
    c.within('tipped by then, radians', again.b.tilt, 0, 0.05);
    again.rig.dispose();
  }],
  ['bucket: another tool sets it down where it is, upright and with its water', (c) => {
    const { rig, b } = holding(960, 640, 0.003);
    const held = { ...b.pose.top };
    rig.key('Digit2', true);
    rig.run(0.05);
    rig.key('Digit2', false);
    const down = until(rig, 1.5, () => b.where === 'ground');
    rig.run(0.5);
    const bottom = bottomOf(b);
    c.within('seconds until it stands', down, 0.05, 0.6);
    c.yes('the shovel is in the hand', rig.state.tool === 'shovel');
    c.within('metres from where it was held', flatTo(bottom, held), 0, 0.05);
    c.within('bottom above the sand, m', bottom.y - rig.world.height(bottom.x, bottom.z), -0.01, 0.025);
    c.within('upright', b.pose.axis.y, 0.995, 1);
    c.within('litres kept', b.water * 1000, 2.9, 3.01);
    c.yes('handle laid down', b.pose.handle > 1.5, b.pose.handle.toFixed(2));
    c.yes('it was heard', rig.sounds.some((s) => (s.kind as string) === 'pail'));
    c.yes('it stays visible', b.pose.visible);
    rig.dispose();
  }],
  ['bucket: G sets it down where it is held, and the visitor does not jump', (c) => {
    const { rig, b } = holding(760, 640, 0.002);
    rig.mouse('pointermove', 1100, 600);
    rig.run(0.6);
    const spot = { ...aheadOf(rig) };
    const eye = rig.last.y;
    rig.key('KeyG', true);
    rig.run(0.1);
    rig.key('KeyG', false);
    let rose = 0;
    const down = until(rig, 1.5, () => { rose = Math.max(rose, rig.last.y - eye); return b.where === 'ground'; });
    rig.run(0.6);
    rose = Math.max(rose, ...rig.frames.slice(-40).map((f) => f.y - eye));
    c.within('seconds until it stands', down, 0.05, 0.8);
    c.within('metres from the spot it was held over', flatTo(bottomOf(b), spot), 0, 0.06);
    c.within('metres the eye rose', rose, -0.01, 0.01);
    c.yes('the bucket tool stays chosen, with empty hands', rig.state.tool === 'bucket' && !b.inHand);
    rig.dispose();
  }],
  ['bucket: 6 takes it back, and so does a click on it with the bucket or the bare hand', (c) => {
    const { rig, b } = holding(960, 640, 0.002);
    rig.key('Digit1', true);
    rig.run(0.05);
    rig.key('Digit1', false);
    rig.run(0.8);
    c.yes('set down for the hand', b.where === 'ground' && rig.state.tool === 'hand');
    rig.key('Digit6', true);
    rig.run(0.05);
    rig.key('Digit6', false);
    rig.run(0.6);
    c.yes('6 takes it back into the hands', b.where === 'hand' && rig.state.tool === 'bucket');
    c.within('litres still in it', b.water * 1000, 1.9, 2.01);
    // Down again with G, then the bare hand clicks on it.
    rig.key('KeyG', true);
    rig.run(0.05);
    rig.key('KeyG', false);
    rig.run(0.8);
    rig.key('Digit1', true);
    rig.run(0.05);
    rig.key('Digit1', false);
    const [x, y] = onScreen(rig, b.centre({ x: 0, y: 0, z: 0 }));
    rig.mouse('pointermove', x, y);
    rig.run(0.3);
    c.yes('the hand cursor offers to take it', rig.state.cursor.kind === 'take', rig.state.cursor.kind);
    rig.press(0);
    rig.run(0.1);
    rig.lift(0);
    rig.run(0.6);
    c.yes('a click with the hand takes it and chooses the bucket', b.where === 'hand' && rig.state.tool === 'bucket');
    c.within('and pours nothing by that click, litres', b.poured * 1000, 0, 0.01);
    // With the bucket tool: down with G, then a click on it.
    rig.key('KeyG', true);
    rig.run(0.05);
    rig.key('KeyG', false);
    rig.run(0.8);
    const [u, v] = onScreen(rig, b.centre({ x: 0, y: 0, z: 0 }));
    rig.mouse('pointermove', u + 300, v);
    rig.run(0.3);
    c.yes('beside it the cursor says it stands elsewhere', rig.state.cursor.kind === 'away', rig.state.cursor.kind);
    rig.mouse('pointermove', u, v);
    rig.run(0.3);
    c.yes('on it the cursor offers to take it', rig.state.cursor.kind === 'take', rig.state.cursor.kind);
    rig.press(0);
    rig.run(0.1);
    rig.lift(0);
    rig.run(0.3);
    c.yes('a click with the bucket tool takes it', b.where === 'hand');
    rig.dispose();
  }],
  ['bucket: out of reach, 6 leaves the hands empty and the cursor points to it', (c) => {
    const { rig, b } = holding(960, 640, 0.002);
    rig.key('Digit2', true);
    rig.run(0.05);
    rig.key('Digit2', false);
    rig.run(0.8);
    const view = rig.controls.saveView();
    rig.controls.applyView({ ...view, position: [view.position[0], view.position[1], view.position[2] + 12] }, { duration: 0 });
    rig.run(0.3);
    rig.key('Digit6', true);
    rig.run(0.05);
    rig.key('Digit6', false);
    rig.run(0.5);
    c.yes('it still stands, the hands are empty', b.where === 'ground' && rig.state.tool === 'bucket');
    c.yes('the cursor says it stands elsewhere', rig.state.cursor.kind === 'away', rig.state.cursor.kind);
    rig.press(0);
    rig.run(0.1);
    rig.lift(0);
    rig.run(0.2);
    c.yes('a click on the sand does not fetch it', b.where === 'ground');
    rig.controls.applyView(view, { duration: 0 });
    rig.run(0.3);
    rig.key('Digit6', true);
    rig.run(0.05);
    rig.key('Digit6', false);
    rig.run(0.5);
    c.yes('back within reach, 6 takes it', b.where === 'hand');
    rig.dispose();
  }],
  ['bucket: on the flank of a round stone it goes down beside it, upright; on a flat stone, on top', (c) => {
    const { rig, b } = holding(960, 640, 0.003);
    // A round stone mostly in the sand ahead, the pointer near its top, where its face slopes by 26 degrees.
    const stone = rig.world.add('sphere', 0.15, 0.3, -1.8, { fixed: true, sink: 0.6 });
    const eye = rig.camera.position;
    const tx = eye.x - stone.p.x, tz = eye.z - stone.p.z, tl = Math.hypot(tx, tz);
    const flank = { x: stone.p.x + (0.065 * tx) / tl, y: stone.p.y + 0.135, z: stone.p.z + (0.065 * tz) / tl };
    reachTo(rig, flank);
    rig.mouse('pointermove', ...onScreen(rig, flank));
    rig.run(0.6);
    c.yes('the pointer is on the stone', rig.state.hover.kind === 'body', rig.state.hover.kind);
    const spot = { ...rig.state.hover.point };
    rig.key('KeyG', true);
    rig.run(0.05);
    rig.key('KeyG', false);
    const down = until(rig, 2, () => b.where === 'ground');
    rig.run(0.4);
    const bottom = bottomOf(b);
    const side = ((bottom.x - stone.p.x) * tx + (bottom.z - stone.p.z) * tz) / tl;
    c.within('seconds until it stands', down, 0.05, 1.2);
    c.within('metres from the middle of the stone: clear of it', flatTo(bottom, stone.p), 0.22, 0.75);
    c.yes('on the side of the visitor', side > 0.1, side.toFixed(2));
    c.within('metres from the pointer', flatTo(bottom, spot), 0.1, 0.6);
    c.within('bottom on the sand, m', bottom.y - rig.world.height(bottom.x, bottom.z), -0.005, 0.02);
    c.within('upright', b.pose.axis.y, 0.995, 1);
    // Taken back and set down on a flat stone: there it stands on top.
    tap(rig, 'Digit6');
    c.yes('taken back', b.where === 'hand');
    const slab = rig.world.add('box', { x: 0.25, y: 0.06, z: 0.25 }, -0.5, -1.7, { fixed: true, sink: 0 });
    const top = { x: slab.p.x, y: slab.p.y + slab.half.y, z: slab.p.z };
    reachTo(rig, top);
    rig.mouse('pointermove', ...onScreen(rig, top));
    rig.run(0.6);
    const on = { ...rig.state.hover.point };
    rig.key('KeyG', true);
    rig.run(0.05);
    rig.key('KeyG', false);
    until(rig, 2, () => b.where === 'ground');
    rig.run(0.4);
    const there = bottomOf(b);
    c.within('on a flat stone: bottom above its top, m', there.y - top.y, 0, 0.02);
    c.within('and metres from the pointer', flatTo(there, on), 0, 0.06);
    rig.dispose();
  }],
  ['bucket: a step through the tools passes it by: it stays where it stands, or is put away again', (c) => {
    const pad = fakePad();
    const shoulder = (rig: Rig, after = 0.3): void => {
      pad.buttons[5] = { pressed: true, value: 1 };
      rig.run(0.1);
      pad.buttons[5] = { pressed: false, value: 0 };
      rig.run(after);
    };
    try {
      const { rig, b } = holding(960, 640, 0.002);
      tap(rig, 'Digit5', 0.8);
      const stood = bottomOf(b);
      c.yes('set down for the beach ball', b.where === 'ground' && rig.state.tool === 'ball', `${b.where}, ${rig.state.tool}`);
      shoulder(rig);
      c.yes('a step on: the bucket tool, the hands empty', rig.state.tool === 'bucket' && b.where === 'ground', `${rig.state.tool}, ${b.where}`);
      shoulder(rig, 0.6);
      const now = bottomOf(b);
      c.yes('the next step: the wall, and the bucket still stands', rig.state.tool === 'wall' && b.where === 'ground', `${rig.state.tool}, ${b.where}`);
      c.within('metres it moved', Math.hypot(now.x - stood.x, now.y - stood.y, now.z - stood.z), 0, 0.001);
      rig.dispose();
      // Never taken out: a step brings it into the hands, the next one puts it away again; one who stays with it sets it down.
      const other = new Rig({ ...DRY, pitch: -35 });
      const o = bucketOf(other);
      other.mouse('pointermove', 960, 640);
      tap(other, 'Digit5', 0.3);
      shoulder(other);
      c.yes('a step onto the bucket brings it out', o.where === 'hand' && other.state.tool === 'bucket', o.where);
      shoulder(other);
      c.yes('the next step puts it away, nothing stands', o.where === 'stowed' && !o.pose.visible && other.state.tool === 'wall', o.where);
      tap(other, 'Digit5', 0.3);
      shoulder(other, 1.6);
      shoulder(other, 0.8);
      c.yes('kept for a while, the next step sets it down', o.where === 'ground', o.where);
      other.dispose();
    } finally { pad.remove(); }
  }],
  ['bucket: a reset of the world puts it away and gives its water back to the sea', (c) => {
    const rig = new Rig({ ...DRY, pail: true, pitch: -35 });
    rig.controls.setTool('bucket');
    rig.mouse('pointermove', 960, 640);
    rig.run(0.8);
    const b = bucketOf(rig);
    b.water = 0.004;
    rig.run(0.3);
    tap(rig, 'Digit2', 0.8);
    c.yes('set down, a body of the world', b.where === 'ground', b.where);
    const returned = b.returned, before = rig.sources.length;
    rig.world.resetPail();
    rig.run(0.1);
    const back = rig.sources.slice(before).reduce((sum, w) => sum + Math.max(0, w.volume), 0);
    c.yes('put away', b.where === 'stowed' && !b.pose.visible && b.water === 0, b.where);
    c.within('litres handed back to the sea', back * 1000, 3.99, 4.01);
    c.within('litres booked as returned', (b.returned - returned) * 1000, 3.99, 4.01);
    rig.dispose();
  }],
];
