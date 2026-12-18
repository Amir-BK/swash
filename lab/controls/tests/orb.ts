/**
 * The water orb: drawn up over water while the button is held, thrown where the pointer is with a click on the sand,
 * let fall by another tool. Every cubic metre it took comes down again with its flood. The rig has no water solver:
 * the orb is given what it asks for, and the floods are the sources it hands over (book 'orb').
 */
import type { Orb } from '../../../src/app/controls/Orb.ts';
import type { Vec3 } from '../../../src/app/contracts.ts';
import { Rig } from '../rig.ts';
import type { Test } from '../tests.ts';
import { onScreen } from './hands.ts';

const BEACH = { waves: false, bodies: false, pitch: -18, settings: { sway: 0 } } as const;

const orbOf = (rig: Rig): Orb => rig.controls.orb;
const flooded = (rig: Rig): number => rig.sources.filter((s) => s.book === 'orb' && s.volume > 0).reduce((sum, s) => sum + s.volume, 0);

/** The first place straight ahead (towards -z) where the mock sea is deeper than `depth`, and the dry sand a few metres before it. */
function places(rig: Rig, depth = 0.25): { water: Vec3; sand: Vec3 } {
  let z = -1;
  while (z > -40 && rig.world.sample(0, z).depth < depth) z -= 0.25;
  const w = rig.world.sample(0, z);
  const sz = -2.5;
  return { water: { x: 0, y: w.level, z }, sand: { x: 0.8, y: rig.world.sample(0.8, sz).sand, z: sz } };
}

/** The orb tool, the pointer on the water, held for `seconds`, let go. */
function drawn(seconds: number): { rig: Rig; orb: Orb; sand: Vec3 } {
  const rig = new Rig(BEACH);
  const { water, sand } = places(rig);
  rig.key('Digit8', true);
  rig.key('Digit8', false);
  const [x, y] = onScreen(rig, water);
  rig.mouse('pointermove', x, y);
  rig.run(0.2);
  rig.press(0);
  rig.run(seconds);
  rig.lift(0);
  return { rig, orb: orbOf(rig), sand };
}

export const orbTests: Test[] = [
  ['orb: drawn up over water, it grows while the button is held', (c) => {
    const { rig, orb } = drawn(3);
    c.yes('the tool is the orb', rig.state.tool === 'orb');
    c.yes('an orb is in the hands', orb.inHand);
    // dr/dt = 0.1 + 0.16 r from 0.1 m: 0.55 m after three seconds.
    c.within('radius after 3 s, m', orb.radius, 0.45, 0.65);
    c.near('it holds what it was given, m³', orb.water, orb.got, 1e-9);
    const more = drawn(8).orb;
    c.within('radius after 8 s, m', more.radius, 1.6, 2.6);
    rig.dispose();
  }],
  ['orb: a click on the sand throws it there, and all its water floods the place', (c) => {
    const { rig, orb, sand } = drawn(2.5);
    rig.run(1.2);
    const water = orb.water;
    const [x, y] = onScreen(rig, sand);
    rig.mouse('pointermove', x, y);
    rig.run(0.05);
    rig.press(0);
    rig.run(0.08);
    rig.lift(0);
    c.yes('it left the hands', !orb.inHand);
    rig.run(4);
    const sources = rig.sources.filter((s) => s.book === 'orb' && s.volume > 0);
    const total = flooded(rig);
    c.near('water let down, m³', total, water, 1e-6);
    c.within('water still in the air, m³', orb.inFlight, 0, 1e-9);
    const cx = sources.reduce((sum, s) => sum + s.x * s.volume, 0) / total, cz = sources.reduce((sum, s) => sum + s.z * s.volume, 0) / total;
    c.within('the flood comes down where the pointer was, m', Math.hypot(cx - sand.x, cz - sand.z), 0, 0.35);
    c.yes('it splashed', rig.sounds.some((s) => s.kind === 'splash'));
    rig.dispose();
  }],
  ['orb: the throw key throws it, another tool lets it fall where it floats', (c) => {
    const a = drawn(1.5);
    a.rig.run(1);
    a.rig.key('KeyG', true);
    a.rig.run(0.1);
    a.rig.key('KeyG', false);
    a.rig.run(0.05);
    c.yes('G throws it', !a.orb.inHand);
    c.within('and the visitor did not jump, m', a.rig.last.y - a.rig.frames[0].y, -0.05, 0.05);
    a.rig.dispose();
    const { rig, orb } = drawn(1.5);
    rig.run(1);
    const water = orb.water;
    rig.key('Digit1', true);
    rig.key('Digit1', false);
    rig.run(3);
    c.yes('it left the hands', !orb.inHand);
    c.near('and came down whole, m³', flooded(rig), water, 1e-6);
    rig.dispose();
  }],
];
