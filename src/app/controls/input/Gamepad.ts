/** Standard gamepad, polled once per frame. Sticks come out round, free of drift and with fine control near the centre. */
import type { ActionId } from '../bindings.ts';
import { clamp } from '../motion.ts';

const DEAD = 0.13;
const FULL = 0.96;

/** One action per button (see bindings.ts). Throwing is the trigger's: hold and release with something in the hand. */
export const BUTTONS: Record<number, ActionId[]> = {
  0: ['up'], 1: ['down'], 2: ['tumble'], 3: ['fly'], 4: ['previousTool'], 5: ['nextTool'], 6: ['alternate'], 7: ['use'],
  8: ['menu'], 11: ['down'], 12: ['bigger'], 13: ['smaller'], 14: ['turnLeft'], 15: ['turnRight'],
};

export class Pad {
  moveX = 0;
  /** Positive is forward. */
  moveY = 0;
  lookX = 0;
  lookY = 0;
  fast = false;
  /** Something moved or was pressed in this frame. */
  active = false;
  private readonly down = new Map<number, boolean>();
  private device: Gamepad | null = null;

  poll(onEdge: (action: ActionId, down: boolean) => void): void {
    this.active = false;
    // Some browsers throw when gamepads are blocked by policy.
    let pads: (Gamepad | null)[] = [];
    try { pads = navigator.getGamepads?.() ?? []; } catch { pads = []; }
    let pad: Gamepad | null = null;
    for (const p of pads) if (p?.connected && (!pad || p.timestamp > pad.timestamp)) pad = p;
    if (!pad) {
      if (this.device) this.release(onEdge);
      return;
    }
    this.device = pad;
    [this.moveX, this.moveY] = stick(pad.axes[0] ?? 0, pad.axes[1] ?? 0, 1.35);
    [this.lookX, this.lookY] = stick(pad.axes[2] ?? 0, pad.axes[3] ?? 0, 2);
    this.moveY = -this.moveY;
    const strength = Math.hypot(this.moveX, this.moveY);
    if (strength < 0.35) this.fast = false;
    if (strength || this.lookX || this.lookY) this.active = true;
    pad.buttons.forEach((b, i) => {
      const was = this.down.get(i) ?? false;
      const now = was ? b.pressed || b.value > 0.25 : b.pressed || b.value > 0.4;
      if (now === was) return;
      this.down.set(i, now);
      this.active = true;
      if (i === 10 && now) this.fast = !this.fast;
      for (const action of BUTTONS[i] ?? []) onEdge(action, now);
    });
  }

  /** Sticks count as centred, for as long as something else reads them. */
  rest(): void { this.moveX = this.moveY = this.lookX = this.lookY = 0; }

  held(action: ActionId): boolean {
    for (const [i, on] of this.down) if (on && BUTTONS[i]?.includes(action)) return true;
    return false;
  }

  /** A short tap in the hand, where the device can do it. Strength and length stay small on purpose. */
  rumble(strength: number, ms: number): void {
    const actuator = (this.device as unknown as { vibrationActuator?: { playEffect?(type: string, o: object): Promise<unknown> } } | null)?.vibrationActuator;
    void actuator?.playEffect?.('dual-rumble', { duration: ms, strongMagnitude: clamp(strength * 0.6, 0, 1), weakMagnitude: clamp(strength, 0, 1) })?.catch(() => undefined);
  }

  private release(onEdge: (action: ActionId, down: boolean) => void): void {
    this.device = null;
    this.rest();
    for (const [i, on] of this.down) if (on) for (const action of BUTTONS[i] ?? []) onEdge(action, false);
    this.down.clear();
  }
}

/** Round dead zone; `curve` above 1 gives fine control for small tilts. */
function stick(x: number, y: number, curve: number): [number, number] {
  const r = Math.hypot(x, y);
  if (r < DEAD) return [0, 0];
  const k = clamp((r - DEAD) / (FULL - DEAD), 0, 1) ** curve / r;
  return [x * k, y * k];
}
