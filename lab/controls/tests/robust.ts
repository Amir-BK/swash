/** Touch, gamepad, lost focus, cancelled gestures, missing browser features, camera moves. */
import { INPUT_MAP, TOOLS, type SavedView } from '../../../src/app/controls/index.ts';
import { BUTTONS } from '../../../src/app/controls/input/Gamepad.ts';
import { helpLines } from '../../../src/ui/inputs.ts';
import { RUN, WALK } from '../../../src/app/controls/Walker.ts';
import { Rig } from '../rig.ts';
import type { Test } from '../tests.ts';
import { onScreen } from './hands.ts';
import { roughness } from './move.ts';

const FLAT = { flat: 1, waves: false, bodies: false, settings: { sway: 0 } } as const;

/** A standard gamepad that only exists in this test. */
export function fakePad(): { axes: number[]; buttons: { pressed: boolean; value: number }[]; remove(): void } {
  const axes = [0, 0, 0, 0];
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false, value: 0 }));
  const own = Object.getOwnPropertyDescriptor(navigator, 'getGamepads');
  Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => [{ connected: true, timestamp: performance.now(), axes, buttons, mapping: 'standard', id: 'test', index: 0 }] });
  return { axes, buttons, remove: () => { if (own) Object.defineProperty(navigator, 'getGamepads', own); else delete (navigator as unknown as Record<string, unknown>).getGamepads; } };
}

/** Pretends that the visitor prefers less motion. */
function reduced<T>(run: () => T): T {
  const real = window.matchMedia;
  window.matchMedia = ((q: string) => ({ ...({} as MediaQueryList), matches: q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} })) as typeof window.matchMedia;
  try { return run(); } finally { window.matchMedia = real; }
}

export const robustTests: Test[] = [
  ['touch: one finger on the sky looks around and glides', (c) => {
    const rig = new Rig({ ...FLAT, width: 390, height: 844 });
    rig.finger(10, 'pointerdown', 300, 150);
    for (let i = 1; i <= 12; i++) rig.at(i / 60, () => rig.finger(10, 'pointermove', 300 - 12 * i, 150));
    rig.at(0.21, () => rig.finger(10, 'pointerup', 156, 150));
    rig.run(0.22);
    const turned = -rig.last.yaw * 57.3;
    c.within('144 px on a phone turn by degrees', turned, 20, 36);
    rig.run(1.5);
    c.within('glide afterwards in degrees', -rig.last.yaw * 57.3 - turned, 10, 60);
    c.yes('no cursor on glass', !rig.state.cursor.visible);
    rig.dispose();
  }],
  ['touch: two fingers walk, spreading them zooms in', (c) => {
    const rig = new Rig({ ...FLAT, width: 390, height: 844, pitch: -8 });
    rig.finger(10, 'pointerdown', 120, 600);
    rig.at(0.03, () => rig.finger(11, 'pointerdown', 260, 600));
    for (let i = 1; i <= 10; i++) rig.at(0.05 + i / 60, () => { rig.finger(10, 'pointermove', 120, 600 - 9 * i); rig.finger(11, 'pointermove', 260, 600 - 9 * i); });
    rig.run(2);
    c.within('speed with the fingers pushed up, m/s', Math.hypot(rig.state.velocity.x, rig.state.velocity.z), 0.9 * WALK, 1.1 * WALK);
    c.yes('forwards, without touching the sand', rig.last.z < -2 && rig.brushes.length === 0, `${rig.last.z.toFixed(2)} m, ${rig.brushes.length} brushes`);
    rig.finger(10, 'pointerup', 120, 510);
    rig.run(0.1);
    const yaw = rig.last.yaw;
    rig.finger(11, 'pointermove', 100, 300);
    rig.finger(11, 'pointerup', 100, 300);
    rig.run(1);
    c.yes('the last finger has no effect', rig.last.yaw === yaw && Math.hypot(rig.state.velocity.x, rig.state.velocity.z) === 0);
    const z = rig.last.z;
    rig.finger(10, 'pointerdown', 170, 560);
    rig.finger(11, 'pointerdown', 230, 560);
    for (let i = 1; i <= 12; i++) rig.at(i / 60, () => { rig.finger(10, 'pointermove', 170 - 6 * i, 560); rig.finger(11, 'pointermove', 230 + 6 * i, 560); });
    rig.run(0.8);
    c.within('spreading them zooms in, field of view in degrees', rig.camera.fov, 15, 45);
    c.within('and leaves the visitor where they stand, m', Math.abs(z - rig.last.z), 0, 0.01);
    rig.finger(10, 'pointerup', 98, 560);
    rig.finger(11, 'pointerup', 302, 560);
    rig.run(0.1);
    rig.dispose();
  }],
  ['touch: tap takes a stone, the other finger looks, a flick throws', (c) => {
    const rig = new Rig({ ...FLAT, width: 390, height: 844, pitch: -30 });
    rig.world.add('sphere', 0.1, 0, -2.6);
    rig.run(0.1);
    rig.finger(10, 'pointerdown', 200, 470);
    rig.run(0.06);
    rig.finger(10, 'pointerup', 200, 470);
    rig.run(1);
    c.yes('in the hand after a tap', rig.state.carrying === 0);
    const { x, y } = rig.state.cursor;
    c.within('waits in the middle of the picture', Math.hypot(x - 195, y - 844 * 0.64), 0, 25);
    rig.finger(10, 'pointerdown', 350, 120);
    for (let i = 1; i <= 10; i++) rig.at(i / 60, () => rig.finger(10, 'pointermove', 350 - 12 * i, 120));
    rig.at(0.5, () => rig.finger(10, 'pointerup', 230, 120));
    rig.run(0.7);
    c.yes('looking around with it', rig.state.carrying === 0 && rig.last.yaw < -0.3, `${(rig.last.yaw * 57.3).toFixed(0)} degrees`);
    const from = { ...rig.state.cursor };
    rig.finger(10, 'pointerdown', from.x, from.y);
    for (let i = 1; i <= 12; i++) rig.at(0.1 + i / 60, () => rig.finger(10, 'pointermove', from.x, from.y - 22 * i));
    rig.at(0.1 + 12 / 60 + 0.004, () => rig.finger(10, 'pointerup', from.x, from.y - 264));
    rig.run(0.5);
    const v = rig.world.thrown;
    c.within('thrown with m/s', v ? Math.hypot(v.x, v.y, v.z) : 0, 4, 13);
    rig.dispose();
  }],
  ['touch: long press on the sky opens the menu, a tap on the far beach walks there', (c) => {
    const rig = new Rig({ ...FLAT, width: 390, height: 844 });
    rig.finger(10, 'pointerdown', 200, 200);
    rig.run(0.6);
    c.yes('menu', rig.menus.length === 1 && rig.menus[0].x === 200);
    rig.finger(10, 'pointermove', 250, 260);
    rig.finger(10, 'pointerup', 250, 260);
    rig.run(0.3);
    c.yes('the view stays', rig.last.yaw === 0 && rig.last.pitch === 0);
    rig.finger(10, 'pointerdown', 200, 510);
    rig.run(0.05);
    rig.finger(10, 'pointerup', 200, 510);
    rig.run(1);
    c.within('walks, m/s', Math.hypot(rig.state.velocity.x, rig.state.velocity.z), 0.9 * WALK, 1.02 * RUN);
    rig.dispose();
  }],
  ['touch: a second finger right after the first undoes the stroke', (c) => {
    const rig = new Rig({ ...FLAT, width: 390, height: 844, pitch: -30 });
    rig.finger(10, 'pointerdown', 200, 500);
    rig.run(0.05);
    rig.finger(11, 'pointerdown', 300, 500);
    rig.run(0.5);
    c.yes('no print in the sand', rig.brushes.length === 0);
    rig.finger(10, 'pointercancel', 200, 500);
    rig.finger(11, 'pointercancel', 300, 500);
    rig.run(0.2);
    rig.finger(10, 'pointerdown', 200, 500);
    rig.run(0.4);
    c.yes('the next single finger strokes again', rig.brushes.length > 5);
    rig.dispose();
  }],
  ['gamepad: no drift, round sticks, trigger grabs and throws, A jumps with the stone in the hand', (c) => {
    const pad = fakePad();
    try {
      const rig = new Rig({ ...FLAT, pitch: -25 });
      pad.axes.splice(0, 4, 0.07, -0.08, 0.05, 0.1);
      rig.run(2);
      c.yes('worn sticks do not move anything', rig.last.x === 0 && rig.last.yaw === 0 && rig.last.z === 0);
      pad.axes.splice(0, 4, 0, -1, 0, 0);
      rig.run(0.6);
      c.near('full stick, m/s', Math.hypot(rig.state.velocity.x, rig.state.velocity.z), WALK, 0.02);
      pad.axes.splice(0, 4, 0, 0, 0, 0);
      rig.run(0.6);
      const { x, z } = rig.state.hover.point;
      rig.world.add('sphere', 0.11, x + 0.16, z);
      rig.run(0.1);
      c.yes('hand in the middle', rig.state.cursor.x === 960 && rig.state.cursor.y === 540 && rig.state.device === 'gamepad');
      c.yes('stone within the forgiving radius', rig.state.cursor.kind === 'grab', `${rig.state.cursor.kind}, ${rig.state.hover.distance.toFixed(2)} m`);
      pad.buttons[7] = { pressed: true, value: 1 };
      rig.run(0.1);
      c.yes('right trigger takes it', rig.state.carrying === 0);
      pad.buttons[7] = { pressed: false, value: 0 };
      rig.run(0.4);
      c.yes('a tap, and it stays in the hand', rig.state.carrying === 0 && rig.world.thrown === null);
      const eye = rig.last.y;
      pad.buttons[0] = { pressed: true, value: 1 };
      rig.run(0.1);
      pad.buttons[0] = { pressed: false, value: 0 };
      rig.run(0.3);
      c.yes('A jumps and throws nothing', Math.max(...rig.frames.slice(-24).map((f) => f.y)) - eye > 0.1 && rig.state.carrying === 0 && rig.world.thrown === null);
      rig.run(1.2);
      pad.buttons[7] = { pressed: true, value: 1 };
      rig.run(1);
      c.within('the trigger held charges', rig.state.cursor.charge, 0.6, 1);
      pad.buttons[7] = { pressed: false, value: 0 };
      rig.run(0.1);
      const v = rig.world.thrown;
      c.within('released, thrown with m/s', v ? Math.hypot(v.x, v.y, v.z) : 0, 5, 5.8);
      pad.axes.splice(0, 4, 0, 0, 1, 0);
      rig.run(1);
      const a = rig.last.yaw;
      rig.run(0.5);
      c.near('full right stick turns by degrees per second', (a - rig.last.yaw) * 2 * 57.3, 2.7 * 57.3, 0.02);
      pad.axes.splice(0, 4, 0, 0, 0, 0);
      const tool = rig.state.tool;
      pad.buttons[5] = { pressed: true, value: 1 };
      rig.run(0.1);
      pad.buttons[5] = { pressed: false, value: 0 };
      rig.run(0.6);
      c.yes('shoulder button changes the tool', tool === 'hand' && rig.state.tool === 'shovel');
      const still = rig.last.yaw;
      rig.run(1);
      c.yes('stops dead', rig.last.yaw === still);
      rig.dispose();
    } finally { pad.remove(); }
  }],
  ['lost focus releases everything', (c) => {
    const rig = new Rig({ ...FLAT, pitch: -25 });
    rig.world.add('sphere', 0.11, 0.1, -2.6);
    rig.run(0.1);
    rig.mouse('pointermove', ...onScreen(rig, rig.world.bodies[0].p));
    rig.run(0.2);
    rig.key('KeyW', true);
    rig.press(0);
    rig.run(0.4);
    c.yes('walking with a stone', rig.state.carrying === 0 && rig.state.velocity.z < -1);
    window.dispatchEvent(new Event('blur'));
    rig.run(1);
    c.yes('stands still', Math.hypot(rig.state.velocity.x, rig.state.velocity.z) === 0);
    c.yes('stone put down, not thrown', rig.state.carrying === null && rig.world.thrown === null);
    const { z } = rig.last;
    rig.lift(0);
    rig.key('KeyW', false);
    rig.run(0.5);
    c.yes('late releases do nothing', rig.last.z === z && rig.world.thrown === null);
    rig.dispose();
  }],
  ['panel: a pause keeps the stone in the hand, and what happens meanwhile does nothing', (c) => {
    const rig = new Rig({ ...FLAT, pitch: -25 });
    const stone = rig.world.add('sphere', 0.11, 0.1, -2.6);
    rig.run(0.1);
    const [x, y] = onScreen(rig, stone.p);
    rig.mouse('pointermove', x, y);
    rig.run(0.2);
    // A click takes the stone; R and the throw key are held when the panel opens.
    rig.press(0);
    rig.run(0.06);
    rig.lift(0);
    rig.run(0.4);
    rig.key('KeyR', true);
    rig.key('KeyG', true);
    rig.run(0.5);
    c.yes('carrying, a throw building up', rig.state.carrying === 0 && rig.state.cursor.charge > 0.3, `charge ${rig.state.cursor.charge.toFixed(2)}`);
    const at = { ...stone.p };
    rig.controls.paused = true;
    rig.run(0.1);
    c.yes('still in the hand, the cursor gone, nothing thrown', rig.state.carrying === 0 && !rig.state.cursor.visible && rig.world.thrown === null);
    // Meanwhile the mouse wanders off, a click lands in the scene, the keys come up.
    rig.path(0, 0.5, 120, (t) => [x + 1200 * t, y - 400 * t]);
    rig.at(0.55, () => rig.press(0));
    rig.at(0.6, () => rig.lift(0));
    rig.at(0.65, () => { rig.key('KeyR', false); rig.key('KeyG', false); });
    rig.run(0.9);
    c.within('the stone stays where it was, m', Math.hypot(stone.p.x - at.x, stone.p.y - at.y, stone.p.z - at.z), 0, 0.005);
    c.yes('nothing thrown, nothing put down', rig.state.carrying === 0 && rig.world.thrown === null);
    rig.controls.paused = false;
    const x0 = rig.state.cursor.x;
    rig.run(1 / 60);
    const first = rig.state.cursor.x - x0;
    rig.run(0.5);
    c.within('back: the first frame covers px of the 600 to where the mouse went', first, 20, 300);
    c.within('... then the hand is at the pointer, px', Math.hypot(rig.state.cursor.x - (x + 600), rig.state.cursor.y - (y - 200)), 0, 3);
    // R is up: a right drag turns the view, not the stone.
    const yaw = rig.state.yaw;
    rig.press(2);
    rig.path(0, 0.3, 250, (t) => [x + 600 - 1000 * t, y - 200]);
    rig.run(0.35);
    rig.lift(2);
    rig.run(0.3);
    c.within('a right drag turns the view by degrees', Math.abs(rig.state.yaw - yaw) * 57.3, 20, 90);
    // The throw that was building up when the panel opened is gone: a tap throws like a tap.
    rig.hold('KeyG', 0, 0.15);
    rig.run(0.3);
    const v = rig.world.thrown;
    c.within('a tap of the throw key afterwards, m/s', v ? Math.hypot(v.x, v.y, v.z) : 0, 2.8, 3.4);
    // A tool key held when the panel opens is up afterwards: the wheel zooms the view again. Pointed at the sky,
    // where the ring of the shovel lies on no sand (on the sand the wheel sets its size, see Hands.wheel).
    rig.key('Digit2', true);
    rig.run(0.2);
    rig.controls.paused = true;
    rig.run(0.1);
    rig.key('Digit2', false);
    rig.run(0.1);
    rig.controls.paused = false;
    rig.mouse('pointermove', 960, 40);
    rig.run(0.3);
    const radius = rig.state.cursor.radius, fov = rig.camera.fov;
    rig.wheel(-200);
    rig.run(0.6);
    c.yes('the wheel after the panel zooms and leaves the shovel alone', rig.state.cursor.radius === radius && fov - rig.camera.fov > 5, `radius ${radius.toFixed(3)} -> ${rig.state.cursor.radius.toFixed(3)}, fov ${fov.toFixed(1)} -> ${rig.camera.fov.toFixed(1)}`);
    rig.dispose();
  }],
  ['cancelled pointer ends a stroke without a click', (c) => {
    const rig = new Rig({ ...FLAT, pitch: -30 });
    rig.mouse('pointermove', 900, 600);
    rig.run(0.2);
    rig.press(0);
    rig.run(0.3);
    rig.mouse('pointercancel', 900, 600, { buttons: 0 });
    const n = rig.brushes.length;
    rig.run(0.3);
    c.yes('stroke ends', n > 5 && rig.brushes.length === n);
    rig.dispose();
  }],
  ['keys: text fields, buttons, shortcuts, layouts', (c) => {
    const rig = new Rig({ ...FLAT, controls: { keyTarget: window } });
    const field = document.createElement('input');
    const button = document.createElement('button');
    document.body.append(field, button);
    const press = (el: Element, code: string, extra: KeyboardEventInit = {}): KeyboardEvent => {
      const e = new KeyboardEvent('keydown', { code, key: code, bubbles: true, cancelable: true, composed: true, ...extra });
      el.dispatchEvent(e);
      return e;
    };
    const up = (el: Element, code: string): void => { el.dispatchEvent(new KeyboardEvent('keyup', { code, key: code, bubbles: true, cancelable: true })); };
    const moves = (): boolean => { const { z } = rig.last ?? { z: 0 }; rig.run(0.3); return rig.last.z !== z; };
    rig.run(0.1);
    field.focus();
    c.yes('typing W in a field does not walk', !press(field, 'KeyW').defaultPrevented && !moves());
    up(field, 'KeyW');
    c.yes('space on a button belongs to the button', !press(button, 'Space').defaultPrevented);
    up(button, 'Space');
    field.blur();
    c.yes('W with the focus on a button still walks', press(button, 'KeyW').defaultPrevented && moves());
    field.focus();
    c.yes('entering a field stops the walk', (rig.run(1), !moves()));
    up(button, 'KeyW');
    field.blur();
    c.yes('Ctrl+R stays with the browser', !press(document.body, 'KeyR', { ctrlKey: true }).defaultPrevented);
    c.yes('Ctrl+W walks crouched as long as the page gets the key', press(document.body, 'KeyW', { ctrlKey: true }).defaultPrevented);
    up(document.body, 'KeyW');
    c.yes('Shift+Tab leaves the canvas', !press(document.body, 'Tab', { shiftKey: true }).defaultPrevented);
    c.yes('Tab asks for the tools', press(document.body, 'Tab').defaultPrevented && (rig.run(0.05), rig.menus.length === 1));
    c.yes('other keys are left alone', !press(document.body, 'KeyP').defaultPrevented && !press(document.body, 'F5').defaultPrevented);
    field.remove();
    button.remove();
    rig.dispose();
  }],
  ['page: no scrolling, no context menu', (c) => {
    const rig = new Rig(FLAT);
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    rig.element.dispatchEvent(menu);
    c.yes('context menu', menu.defaultPrevented);
    c.yes('wheel', rig.wheel(50, 900, 500).defaultPrevented);
    c.yes('pinch on a trackpad', rig.wheel(5, 900, 500, { ctrlKey: true }).defaultPrevented);
    c.yes('touch', rig.element.style.touchAction === 'none');
    rig.dispose();
  }],
  ['tool menu: keys and sticks belong to it while it is open', (c) => {
    const pad = fakePad();
    try {
      const rig = new Rig(FLAT);
      rig.mouse('pointermove', 700, 300);
      rig.run(0.1);
      rig.key('Tab', true);
      rig.run(0.1);
      const [menu] = rig.menus;
      c.yes('request has everything the ring needs', rig.menus.length === 1 && menu.x === 700 && menu.y === 300 && menu.tools === TOOLS && menu.current === 'hand');
      c.yes('cursor gone', !rig.state.cursor.visible);
      const again = new KeyboardEvent('keydown', { code: 'Tab', key: 'Tab', bubbles: true, cancelable: true });
      rig.keys.dispatchEvent(again);
      rig.key('KeyW', true);
      pad.axes.splice(0, 4, 1, 1, 1, 1);
      pad.buttons[0] = pad.buttons[8] = { pressed: true, value: 1 };
      rig.run(0.5);
      c.yes('the visitor neither moves nor turns nor asks again', rig.last.z === 0 && rig.last.x === 0 && rig.last.yaw === 0 && rig.last.y === 2.7 && rig.menus.length === 1 && !again.defaultPrevented);
      pad.axes.splice(0, 4, 0, 0, 0, 0);
      menu.onPick('stick');
      menu.onClose('stick');
      rig.run(0.3);
      c.yes('tool chosen, the button that closed the menu does not open it again', rig.state.tool === 'stick' && rig.menus.length === 1 && rig.last.y === 2.7);
      pad.buttons[0] = pad.buttons[8] = { pressed: false, value: 0 };
      rig.key('KeyW', false);
      rig.hold('KeyD', 0, 0.5);
      rig.run(0.5);
      c.yes('keys work again', rig.last.x > 0.3);
      rig.dispose();
    } finally { pad.remove(); }
  }],
  ['questions to the world stay within what the physics answers sharply', (c) => {
    const rig = new Rig({ width: 1920, height: 1080, eye: [-4, 1.7, 0.5], pitch: -25, controls: { cursor: true } });
    rig.mouse('pointermove', 960, 600);
    rig.hold('KeyW', 0, 12);
    rig.run(4);
    rig.press(0);
    rig.path(0, 3, 250, (t) => [960 + 500 * Math.sin(3 * t), 600 + 200 * Math.sin(5 * t)]);
    rig.run(3);
    rig.lift(0);
    rig.controls.setTool('shovel');
    rig.press(0);
    rig.path(0, 2, 250, (t) => [960 + 400 * Math.sin(2 * t), 600]);
    rig.run(2);
    rig.lift(0);
    rig.run(4);
    const { most } = rig.world;
    c.within('different points per frame', most.points, 1, 31);
    c.within('rays per frame', most.rays, 1, 3);
    c.within('body picks per frame', most.picks, 1, 20);
    c.within('collision queries per frame', most.moves, 1, 1);
    rig.dispose();
  }],
  ['right click without moving asks for the menu', (c) => {
    const rig = new Rig(FLAT);
    rig.mouse('pointermove', 700, 300);
    rig.run(0.1);
    rig.press(2);
    rig.run(0.1);
    rig.lift(2);
    rig.run(0.1);
    c.yes('at the pointer', rig.menus.length === 1 && rig.menus[0].x === 700 && rig.menus[0].y === 300);
    c.yes('the view stays', rig.last.yaw === 0);
    rig.dispose();
  }],
  ['browser without pointer lock', (c) => {
    const proto = Element.prototype as unknown as { requestPointerLock?: unknown };
    const real = proto.requestPointerLock;
    proto.requestPointerLock = undefined;
    try {
      const rig = new Rig(FLAT);
      rig.hold('KeyM', 0, 0.1);
      rig.run(0.3);
      rig.mouse('pointermove', 700, 300);
      rig.press(2);
      rig.path(0, 0.2, 250, (t) => [700 + 1000 * t, 300]);
      rig.run(0.4);
      c.yes('looks around as usual', rig.last.yaw < -0.3);
      rig.dispose();
    } finally { proto.requestPointerLock = real; }
  }],
  ['resize: rays follow the new picture', (c) => {
    const rig = new Rig({ ...FLAT, pitch: -20 });
    rig.element.style.width = '800px';
    rig.element.style.height = '600px';
    window.dispatchEvent(new Event('resize'));
    rig.mouse('pointermove', 400, 300);
    rig.run(0.1);
    // The middle of the picture looks 20 degrees down from 1.7 m.
    c.near('distance in the middle in m', rig.state.hover.distance, 1.7 / Math.sin(20 / 57.2958), 0.002);
    rig.dispose();
  }],
  ['opening move: smooth, skipped by any input without a jump', (c) => {
    const rig = new Rig(FLAT);
    rig.run(0.1);
    rig.controls.intro();
    const a = rig.frames.length;
    rig.run(4);
    const f = rig.frames.slice(a);
    c.near('begins low above the sand, m', f[0].y - 1, 0.36, 0.05);
    c.near('ends at eye height, m', rig.last.y - 1, 1.7, 1e-6);
    c.within('largest acceleration in m/s2', Math.max(roughness(f, 'x'), roughness(f, 'y'), roughness(f, 'z')), 0, 1.2);
    rig.controls.intro();
    rig.run(1.7);
    const b = rig.frames.length;
    rig.key('KeyD', true);
    rig.run(0.5);
    const g = rig.frames.slice(b - 3);
    c.within('interrupted: largest step of the eyes between two frames, m', Math.max(...g.slice(1).map((v, i) => Math.hypot(v.x - g[i].x, v.y - g[i].y, v.z - g[i].z))), 0, 0.06);
    c.yes('and walks at once', rig.state.velocity.x > 1);
    rig.key('KeyD', false);
    rig.run(2);
    c.near('full height', rig.last.y - 1, 1.7, 0.001);
    rig.dispose();
  }],
  ['idle: drifts after 45 s, stops at once', (c) => {
    const rig = new Rig(FLAT);
    rig.mouse('pointermove', 900, 400);
    rig.run(44);
    const still = rig.last;
    c.yes('calm before', !rig.state.idle && still.x === 0 && still.yaw === 0);
    rig.run(40);
    c.yes('idle', rig.state.idle);
    c.within('moved by m', Math.hypot(rig.last.x, rig.last.z), 0.05, 1.2);
    c.within('fastest in m/s', Math.max(...rig.frames.slice(-1200).map((v, i, l) => (i ? Math.hypot(v.x - l[i - 1].x, v.z - l[i - 1].z) / v.dt : 0))), 0.005, 0.15);
    c.yes('no footprints', rig.stamps.length === 0);
    rig.mouse('pointermove', 905, 400);
    rig.run(1 / 60);
    const at = rig.last;
    rig.run(0.5);
    c.within('after an input, way until it stands, m', Math.hypot(rig.last.x - at.x, rig.last.z - at.z), 0, 1e-9);
    c.within('... and turn in degrees', Math.abs(rig.last.yaw - at.yaw) * 57.3, 0, 0.02);
    rig.dispose();
  }],
  ['less motion: no opening, no drift, no sway, no glide, views cut', (c) => {
    reduced(() => {
      const rig = new Rig({ flat: 1, waves: false, bodies: false, settings: { sway: 1 } });
      rig.controls.intro();
      rig.run(0.1);
      c.near('no opening', rig.last.y, 2.7, 1e-9);
      rig.hold('KeyW', 0, 2);
      rig.run(3);
      c.yes('no sway', rig.frames.every((f) => f.y === 2.7));
      const view: SavedView = { position: [5, 2.7, 5], yaw: 1, pitch: 0, fov: 40, mode: 'walk', stance: 1.7 };
      rig.controls.applyView(view);
      rig.run(1 / 60);
      c.yes('view at once', rig.last.x === 5 && rig.cuts === 2);
      rig.run(60);
      c.yes('no drift', rig.last.x === 5);
      rig.dispose();
    });
  }],
  ['views: save, glide back, take over on the way', (c) => {
    const rig = new Rig({ ...FLAT, yaw: 170 });
    rig.run(0.2);
    const view = rig.controls.saveView();
    rig.hold('KeyW', 0, 3);
    rig.mouse('pointermove', 400, 400);
    rig.press(2);
    rig.path(0, 0.5, 250, (t) => [400 - 800 * t, 400]);
    rig.at(0.8, () => rig.lift(2));
    rig.run(4);
    rig.controls.applyView(view);
    const from = rig.frames.length - 1;
    rig.run(4);
    const f = rig.frames.slice(from);
    c.within('back at the place, m', Math.hypot(rig.last.x - view.position[0], rig.last.y - view.position[1], rig.last.z - view.position[2]), 0, 1e-6);
    const off = (rig.last.yaw - view.yaw) / (2 * Math.PI);
    c.within('same direction, turns off by', Math.abs(off - Math.round(off)), 0, 1e-9);
    c.within('largest turn between two frames in degrees, so the short way round', Math.max(...f.slice(1).map((v, i) => Math.abs(v.yaw - f[i].yaw))) * 57.3, 0.01, 3);
    c.within('largest acceleration in m/s2', Math.max(roughness(f, 'x'), roughness(f, 'z')), 0, 40);
    c.yes('no cut', rig.cuts === 0);
    rig.dispose();
  }],
  ['bindings: every key and every gamepad button does one thing', (c) => {
    const owners = new Map<string, string[]>();
    for (const { action, keys } of INPUT_MAP) for (const key of keys) owners.set(key, [...(owners.get(key) ?? []), action]);
    const twice = [...owners].filter(([, actions]) => actions.length > 1);
    c.yes('keys', twice.length === 0, twice.map(([key, actions]) => `${key}: ${actions.join(', ')}`).join('; '));
    const crowded = Object.entries(BUTTONS).filter(([, actions]) => actions.length > 1);
    c.yes('gamepad buttons', crowded.length === 0, crowded.map(([button, actions]) => `${button}: ${actions.join(', ')}`).join('; '));
  }],
  ['help: every action has a label in both languages and a way to reach it', (c) => {
    c.yes('labels', INPUT_MAP.every((e) => e.label.de.length > 2 && e.label.en.length > 2));
    c.yes('reachable', INPUT_MAP.every((e) => e.keys.length > 0 || e.mouse || e.touch || e.gamepad));
    for (const device of ['mouse', 'touch', 'gamepad'] as const) {
      const lines = helpLines(INPUT_MAP, device, 'de');
      c.within(`lines in the help of the UI for ${device}`, lines.length, 5, 20);
      for (const line of lines) c.note(`${line.label}: ${[line.gesture, ...line.caps.map((cap) => cap.text || cap.title)].filter(Boolean).join(' ')}`);
    }
  }],
];
