/**
 * Slider that covers the whole row.
 *
 * Dragging from anywhere on the row moves the value by the distance travelled.
 * Pressing the line itself takes the value there first, with a short glide so
 * the scene never jumps. Shift slows every movement down to a tenth.
 */
import type { RangeDef, SettingKey } from '../../app/settings.ts';
import { clamp, h, lerp, setAttribute, setText } from '../dom.ts';
import { quantize, readout } from '../language.ts';
import { FrameLoop } from '../spring.ts';
import type { Row, RowHost } from './row.ts';
import { LineTrack, type Track } from './track.ts';

const FINE = 0.1;
/** Time constant of the glide in seconds. */
const GLIDE = 0.05;
const DOUBLE_TAP = 340;
/** A press that stays this long counts as holding the slider, even without movement. */
const HOLD = 200;

/** Step for wheel and arrow keys: a round multiple of the fine step, about fifty over the whole range. */
export function coarseStep(def: RangeDef): number {
  const wanted = (def.max - def.min) / 48;
  let step = def.step;
  for (const k of [2, 5, 10, 20, 50, 100]) if (def.step * k <= wanted * 1.0001) step = def.step * k;
  return step;
}

interface Press { pointer: number; x: number; y: number; width: number; time: number; onLine: boolean; moved: boolean; double: boolean; threshold: number; hold: number }

export class Slider implements Row {
  readonly element: HTMLElement;
  private readonly number = h('span', { class: 'sw-value__number' });
  private readonly unit = h('span', { class: 'sw-value__unit' });
  private readonly coarse: number;
  private readonly cyclic: boolean;
  private press: Press | null = null;
  /** Where the hand is, before rounding to steps. */
  private position = 0;
  private anchor = { x: 0, position: 0 };
  private fine = false;
  private lastTap = { time: -Infinity, x: 0 };
  private wheelRest = 0;
  private readonly glide = new FrameLoop((dt) => this.glideOn(dt));
  private goal = 0;

  constructor(readonly key: SettingKey, private readonly def: RangeDef, private readonly host: RowHost, private readonly track: Track = new LineTrack(def), className = '') {
    this.coarse = coarseStep(def);
    this.cyclic = key === 'time' || (def.unit === '°' && def.max - def.min === 360);
    const label = host.text(def.label);
    this.element = h('div', {
      class: `sw-row sw-slider ${className}`, role: 'slider', tabindex: 0, 'aria-label': label,
      'aria-valuemin': def.min, 'aria-valuemax': def.max, 'aria-orientation': 'horizontal', title: def.hint ? host.text(def.hint) : null,
    },
      h('span', { class: 'sw-row__glass', 'aria-hidden': 'true' }),
      h('span', { class: 'sw-row__head' }, h('span', { class: 'sw-label' }, label), h('span', { class: 'sw-value' }, this.number, this.unit)),
      track.element);

    const options = { signal: host.signal };
    this.element.addEventListener('pointerdown', (e) => this.down(e), options);
    this.element.addEventListener('pointermove', (e) => this.move(e), options);
    this.element.addEventListener('pointerup', (e) => this.up(e, false), options);
    this.element.addEventListener('pointercancel', (e) => this.up(e, true), options);
    this.element.addEventListener('lostpointercapture', (e) => this.up(e, true), options);
    this.element.addEventListener('keydown', (e) => this.keyDown(e), options);
    this.element.addEventListener('wheel', (e) => this.wheel(e), { ...options, passive: false });
    this.refresh();
  }

  private get value(): number { return this.host.settings.get(this.key) as number; }
  private positionOf(value: number): number { return (value - this.def.min) / (this.def.max - this.def.min); }

  refresh(): void {
    const value = this.value;
    // The knob follows the hand while it is held and rests on the stepped value afterwards.
    if (!this.press?.moved && !this.glide.running) this.position = this.positionOf(value);
    this.track.show(this.position, value);
    const text = readout(this.def, value, this.host.language);
    setText(this.number, text.number);
    setText(this.unit, text.unit);
    setAttribute(this.element, 'aria-valuenow', String(value));
    setAttribute(this.element, 'aria-valuetext', this.describe(value, text.number + text.unit));
  }

  /** Spoken value, the time control adds the part of the day. */
  protected describe(_value: number, text: string): string { return text; }

  private commit(position: number): void {
    this.position = clamp(position, 0, 1);
    const next = quantize(this.def, lerp(this.def.min, this.def.max, this.position));
    if (next !== this.value) this.host.settings.set(this.key, next as never);
    else this.refresh();
  }

  private glideTo(position: number): void {
    this.goal = clamp(position, 0, 1);
    if (this.host.reducedMotion()) this.commit(this.goal);
    else this.glide.start();
  }

  private glideOn(dt: number): boolean {
    const next = lerp(this.position, this.goal, 1 - Math.exp(-dt / GLIDE));
    const arrived = Math.abs(next - this.goal) < 0.001;
    if (arrived) this.glide.stop();
    this.commit(arrived ? this.goal : next);
    return !arrived;
  }

  private begin(): void {
    this.element.classList.add('sw-row--held');
    this.host.scrub(this.element);
  }

  private down(event: PointerEvent): void {
    if (event.button !== 0 || this.press) return;
    const box = this.track.element.getBoundingClientRect();
    const touch = event.pointerType === 'touch';
    const now = performance.now();
    const double = now - this.lastTap.time < DOUBLE_TAP && Math.abs(event.clientX - this.lastTap.x) < 24;
    const onLine = !touch && !double && event.clientY >= box.top - 5;
    this.element.setPointerCapture(event.pointerId);
    const hold = window.setTimeout(() => { if (this.press) this.begin(); }, HOLD);
    this.press = { pointer: event.pointerId, x: event.clientX, y: event.clientY, width: Math.max(1, box.width), time: now, onLine, moved: false, double, threshold: touch ? 6 : 3, hold };
    this.fine = event.shiftKey;
    this.anchor = { x: event.clientX, position: onLine ? (event.clientX - box.left) / box.width : this.position };
    if (onLine && !event.shiftKey) this.glideTo(this.anchor.position);
    else if (onLine) this.anchor.position = this.position;
  }

  private move(event: PointerEvent): void {
    const press = this.press;
    if (!press || event.pointerId !== press.pointer) return;
    if (!press.moved) {
      if (Math.abs(event.clientX - press.x) < press.threshold) return;
      press.moved = true;
      this.begin();
      if (!press.onLine) this.anchor.x = event.clientX;
    }
    const at = this.glide.running ? this.goal : this.position;
    if (event.shiftKey !== this.fine) {
      this.fine = event.shiftKey;
      this.anchor = { x: event.clientX, position: at };
    }
    const raw = this.anchor.position + ((event.clientX - this.anchor.x) / press.width) * (this.fine ? FINE : 1);
    const next = clamp(raw, 0, 1);
    // A relative drag that runs past the end answers at once when it turns back.
    if (next !== raw && !press.onLine) this.anchor = { x: event.clientX, position: next };
    if (this.glide.running) this.goal = next;
    else this.commit(next);
  }

  private up(event: PointerEvent, cancelled: boolean): void {
    const press = this.press;
    if (!press || event.pointerId !== press.pointer) return;
    this.press = null;
    clearTimeout(press.hold);
    this.element.classList.remove('sw-row--held');
    this.host.scrub(null);
    // An upright swipe is someone scrolling past, not a tap.
    const still = !press.moved && !cancelled && Math.abs(event.clientY - press.y) < press.threshold * 2;
    if (still) {
      const box = this.track.element.getBoundingClientRect();
      if (press.double) {
        this.lastTap.time = -Infinity;
        this.glideTo(this.positionOf(this.def.value));
        return;
      }
      this.lastTap = { time: performance.now(), x: event.clientX };
      // A tap on the line moves there as well. Elsewhere it does nothing, so scrolling thumbs change nothing.
      if (event.pointerType === 'touch' && event.clientY >= box.top - 8) this.glideTo((event.clientX - box.left) / box.width);
    }
    if (!this.glide.running) this.refresh();
  }

  private step(amount: number): void {
    const { min, max } = this.def;
    let next = this.value + amount;
    if (this.cyclic) next = next > max ? next - (max - min) : next < min ? next + (max - min) : next;
    this.glide.stop();
    this.position = this.positionOf(clamp(next, min, max));
    this.commit(this.position);
  }

  private keyDown(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const step = event.shiftKey ? this.def.step : this.coarse;
    const { min, max } = this.def;
    switch (event.key) {
      case 'ArrowRight': case 'ArrowUp': this.step(step); break;
      case 'ArrowLeft': case 'ArrowDown': this.step(-step); break;
      case 'PageUp': this.step(this.coarse * 5); break;
      case 'PageDown': this.step(-this.coarse * 5); break;
      case 'Home': this.step(min - this.value); break;
      case 'End': this.step(max - this.value); break;
      case 'Delete': case 'Backspace': this.glideTo(this.positionOf(this.def.value)); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  private wheel(event: WheelEvent): void {
    if (event.ctrlKey || (this.host.scrollable() && document.activeElement !== this.element)) return;
    event.preventDefault();
    // Shift turns the wheel sideways in most browsers.
    const delta = (event.deltaY || event.deltaX) * (event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 100 : 1);
    this.wheelRest -= delta / 100;
    const notches = Math.trunc(this.wheelRest * (event.shiftKey ? 1 : 2)) / (event.shiftKey ? 1 : 2);
    if (!notches) return;
    this.wheelRest -= notches;
    const step = event.shiftKey ? this.def.step : this.coarse;
    this.step(Math.sign(notches) * Math.max(this.def.step, Math.abs(notches) * step));
  }
}
