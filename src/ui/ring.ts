/**
 * Radial tool menu. Works with a held button (drag to a tool and let go), with
 * single taps, with the keyboard and with a gamepad.
 *
 * While it is open it takes every pointer movement and press before the scene
 * sees it. Releases pass through, so nobody is left with a stuck button.
 */
import type { Text } from '../app/settings.ts';
import { clamp, fromMarkup, h, setAttribute, setText, uniqueId } from './dom.ts';
import { Glass } from './glass.ts';
import { icon, type IconName } from './icons.ts';
import { STRINGS } from './language.ts';
import type { UiContext } from './types.ts';

export interface RingTool {
  id: string;
  label: Text | string;
  /** 'hand', 'shovel', 'pour', 'stick', 'ball', any other icon of the set, or raw SVG markup. Default: the id. */
  icon?: IconName | (string & {});
}

export interface RingRequest {
  /** Where to open, in viewport pixels. The ring moves inwards when it would leave the screen. */
  x: number;
  y: number;
  tools: readonly RingTool[];
  /** Id of the tool in use. */
  current?: string;
  onPick(id: string): void;
  /** Called after the ring has closed, with the picked id or null. */
  onClose?(id: string | null): void;
  /** event.code of the key that opened the ring: pressed again it closes it, let go it picks. Default Tab. */
  key?: string;
  /** What the ring offers, for screen readers. Default: tools. */
  title?: Text;
}

const OUTER = 116;
const INNER = 46;
const ICONS_AT = 80;
/** Inside this distance from the centre nothing is meant. */
const DEAD = 26;
const MARGIN = 12;
/** Deflection of a stick from which it counts as pointing. */
const STICK = 0.5;

const at = (radius: number, degrees: number): [number, number] => {
  const a = ((degrees - 90) * Math.PI) / 180;
  return [radius * Math.cos(a), radius * Math.sin(a)];
};
const polar = (radius: number, degrees: number): string => at(radius, degrees).map((v) => v.toFixed(2)).join(' ');
const arc = (radius: number, half: number): string => `M${polar(radius, -half)}A${radius} ${radius} 0 0 1 ${polar(radius, half)}`;

/** Ring segment around 12 o'clock with soft corners. */
function segment(half: number, inner: number, outer: number): string {
  const r = 9, a = (r / outer) * (180 / Math.PI), b = (r / inner) * (180 / Math.PI);
  return `M${polar(outer, -half + a)}A${outer} ${outer} 0 0 1 ${polar(outer, half - a)}Q${polar(outer, half)} ${polar(outer - r, half)}L${polar(inner + r, half)}Q${polar(inner, half)} ${polar(inner, half - b)}`
    + `A${inner} ${inner} 0 0 0 ${polar(inner, -half + b)}Q${polar(inner, -half)} ${polar(inner + r, -half)}L${polar(outer - r, -half)}Q${polar(outer, -half)} ${polar(outer, -half + a)}Z`;
}

export class ToolRing {
  readonly element = h('div', { class: 'sw-ring' });
  private readonly plate = h('div', { class: 'sw-ring__plate', role: 'menu', tabindex: -1 });
  private readonly label = h('span', { class: 'sw-ring__label', 'aria-hidden': 'true' });
  private readonly segments = h('div', { class: 'sw-ring__segments', 'aria-hidden': 'true' });
  private readonly mark = h('div', { class: 'sw-ring__mark', 'aria-hidden': 'true' });
  private glass: Glass | null = null;
  private items: HTMLButtonElement[] = [];
  private built = new AbortController();
  private request: RingRequest | null = null;
  private highlighted = -1;
  private rotation = 0;
  private centre = { x: 0, y: 0 };
  private start = { x: 0, y: 0 };
  private virtual = { x: 0, y: 0 };
  private pointed = false;
  private listening: AbortController | null = null;
  private focusBefore: HTMLElement | null = null;
  private lastPointer = 'mouse';
  private pressed = new Set<number>();

  constructor(private readonly context: UiContext, private readonly definitions: SVGSVGElement, private readonly onChange: (open: boolean) => void) {
    this.element.hidden = true;
    this.plate.setAttribute('aria-label', context.text(STRINGS.tools));
    this.element.append(this.plate);
    addEventListener('pointerdown', (event) => { this.lastPointer = event.pointerType; }, { signal: context.signal, capture: true, passive: true });
  }

  get isOpen(): boolean { return this.request !== null; }
  /** Index under the pointer, the stick or the arrow keys, -1 for none. */
  get highlight(): number { return this.highlighted; }

  /** Draws the rim of the glass ahead of time, so the first opening does not cost a frame. */
  prepare(): void {
    if (this.glass) return;
    this.glass = new Glass(this.definitions, { radius: OUTER, className: 'sw-ring__glass' });
    this.glass.resize(OUTER * 2, OUTER * 2, false);
    this.plate.append(this.glass.element, this.segments, this.mark, this.label);
  }

  /**
   * Shows the ring in the middle of the screen without taking any input or focus, and returns the way
   * back. Meant for the time under the start screen: the GPU then prepares the effects of the glass
   * before anybody opens the real thing.
   */
  warm(tools: readonly RingTool[]): () => void {
    if (this.request || !tools.length) return () => undefined;
    this.prepare();
    this.build({ tools });
    const scale = this.context.scale();
    this.plate.style.left = `${innerWidth / 2 / scale}px`;
    this.plate.style.top = `${innerHeight / 2 / scale}px`;
    this.items[0]?.classList.add('sw-ring__item--on');
    this.segments.classList.add('sw-ring__segments--on');
    this.element.hidden = false;
    void this.plate.offsetWidth;
    this.element.classList.add('sw-ring--shown');
    return () => {
      if (this.request) return;
      this.element.classList.remove('sw-ring--shown');
      this.segments.classList.remove('sw-ring__segments--on');
      this.element.hidden = true;
    };
  }

  open(request: RingRequest): void {
    if (this.request) this.close();
    if (!request.tools.length) return;
    this.request = request;
    this.prepare();
    this.build(request);
    const scale = this.context.scale();
    const reach = (OUTER + MARGIN) * scale;
    const { innerWidth: width, innerHeight: height } = window;
    this.centre = { x: width < reach * 2 ? width / 2 : clamp(request.x, reach, width - reach), y: height < reach * 2 ? height / 2 : clamp(request.y, reach, height - reach) };
    this.start = { x: request.x, y: request.y };
    this.virtual = { x: 0, y: 0 };
    this.pointed = false;
    this.plate.style.left = `${this.centre.x / scale}px`;
    this.plate.style.top = `${this.centre.y / scale}px`;
    // The plate opens out of the point that was pressed.
    this.plate.style.transformOrigin = `${(request.x - this.centre.x) / scale}px ${(request.y - this.centre.y) / scale}px`;
    // A mouse needs its cursor back. A finger keeps its target in the scene, which has to see it lift.
    this.element.classList.toggle('sw-ring--pointer', this.lastPointer !== 'touch');
    this.highlighted = -1;
    this.plate.setAttribute('aria-label', this.context.text(request.title ?? STRINGS.tools));
    this.onChange(true);
    this.element.hidden = false;
    this.setHighlight(-1);
    void this.plate.offsetWidth;
    this.element.classList.add('sw-ring--shown');
    const focused = document.activeElement;
    this.focusBefore = focused instanceof HTMLElement && focused !== document.body ? focused : null;
    this.plate.focus({ preventScroll: true });
    this.listen();
  }

  private build({ tools, current }: Pick<RingRequest, 'tools' | 'current'>): void {
    this.items.forEach((item) => item.remove());
    // Listeners of the old items go with them, the signal of the interface would keep them alive.
    this.built.abort();
    this.built = new AbortController();
    const turn = 360 / tools.length;
    const half = turn / 2 - 2;
    const box = `viewBox="${-OUTER} ${-OUTER} ${OUTER * 2} ${OUTER * 2}"`;
    this.segments.replaceChildren(fromMarkup(`<svg ${box}><path class="sw-ring__segment" d="${segment(half, INNER + 4, OUTER - 12)}"/><path class="sw-ring__arc" d="${arc(OUTER - 8.5, half - 5)}"/></svg>`));
    // The tool in use keeps a short line on the inner side.
    const used = tools.findIndex((tool) => tool.id === current);
    this.mark.replaceChildren(fromMarkup(`<svg ${box}><path class="sw-ring__used" d="${arc(INNER + 11, 11)}" transform="rotate(${Math.max(0, used) * turn})"/></svg>`));
    this.mark.hidden = used < 0;
    this.items = tools.map((tool, index) => {
      const name = this.context.text(tool.label);
      const item = h('button', { class: 'sw-ring__item', type: 'button', role: 'menuitemradio', tabindex: -1, id: uniqueId('tool'), 'aria-label': name, 'aria-checked': String(index === used) }, icon(tool.icon ?? tool.id));
      const [x, y] = at(ICONS_AT, index * turn);
      item.style.transform = `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px)`;
      // Screen readers click without any pointer movement.
      item.addEventListener('click', (event) => { if (event.detail === 0) this.finish(index); }, { signal: this.built.signal });
      this.plate.append(item);
      return item;
    });
  }

  private listen(): void {
    this.listening = new AbortController();
    const { signal } = this.listening;
    const options = { capture: true, signal };
    const swallow = (event: Event): void => { event.preventDefault(); event.stopImmediatePropagation(); };
    addEventListener('pointermove', (event) => { swallow(event); this.point(event); }, options);
    addEventListener('pointerdown', (event) => {
      swallow(event);
      if (event.button > 0) this.close();
      else this.point(event, true);
    }, options);
    addEventListener('pointerup', (event) => {
      // The long press itself ends here as well: without movement the ring stays open for a tap.
      if (event.button === 0 || event.pointerType !== 'mouse') this.lift(event);
    }, options);
    for (const type of ['mousedown', 'click', 'dblclick', 'contextmenu', 'wheel', 'touchstart', 'touchmove'] as const) addEventListener(type, swallow, { ...options, passive: false });
    addEventListener('keydown', (event) => this.keyDown(event), options);
    // The key that opened the ring picks on release, like the button of a long press.
    addEventListener('keyup', (event) => { if (event.code === (this.request?.key ?? 'Tab')) this.release(); }, options);
    addEventListener('blur', () => this.close(), options);
    addEventListener('resize', () => this.close(), options);
    this.pressed = new Set(this.pads().flatMap((pad) => pad.buttons.flatMap((button, i) => (button.pressed ? [i] : []))));
    const poll = (): void => {
      if (signal.aborted || !this.request) return;
      this.pollPads();
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
  }

  // ------------------------------------------------------------------ gamepad

  private pads(): Gamepad[] {
    try { return navigator.getGamepads().filter((pad): pad is Gamepad => Boolean(pad?.connected)); } catch { return []; }
  }

  /** Either stick points, A picks, B closes. The button that opened the ring picks when it is let go. */
  private pollPads(): void {
    for (const pad of this.pads()) {
      const [lx = 0, ly = 0, rx = 0, ry = 0] = pad.axes;
      if (Math.hypot(rx, ry) > STICK || Math.hypot(lx, ly) > STICK) this.aim(Math.hypot(rx, ry) > STICK ? rx : lx, Math.hypot(rx, ry) > STICK ? ry : ly);
      for (let i = 0; i < pad.buttons.length; i++) {
        const down = pad.buttons[i].pressed, before = this.pressed.has(i);
        if (down === before) continue;
        if (down) this.pressed.add(i);
        else this.pressed.delete(i);
        if (down && i === 0) this.release();
        else if (down && (i === 1 || i === 8)) this.close();
        else if (!down && i === 8) this.release();
        if (!this.request) return;
      }
    }
  }

  /** Points with a stick: direction from the centre, x to the right and y down, -1..1. Small deflections change nothing. */
  aim(x: number, y: number): void {
    if (!this.request || Math.hypot(x, y) < STICK) return;
    this.setHighlight(this.indexAt(x * OUTER * this.context.scale(), y * OUTER * this.context.scale()));
  }

  // ------------------------------------------------------------------ pointer

  private indexAt(x: number, y: number): number {
    const count = this.items.length;
    if (Math.hypot(x, y) < DEAD * this.context.scale()) return -1;
    const degrees = (Math.atan2(x, -y) * 180) / Math.PI + 360;
    return Math.round((degrees % 360) / (360 / count)) % count;
  }

  private point(event: PointerEvent, pressed = false): void {
    if (document.pointerLockElement) {
      // A captured pointer has no position, its movements add up instead.
      const reach = OUTER * 0.7;
      const x = this.virtual.x + event.movementX, y = this.virtual.y + event.movementY;
      const shrink = Math.min(1, reach / (Math.hypot(x, y) || 1));
      this.virtual = { x: x * shrink, y: y * shrink };
      this.pointed = true;
      this.setHighlight(this.indexAt(this.virtual.x, this.virtual.y));
      return;
    }
    // A finger that only trembles during the long press has not chosen anything.
    if (!pressed && !this.pointed && Math.hypot(event.clientX - this.start.x, event.clientY - this.start.y) < 8) return;
    this.pointed = true;
    this.setHighlight(this.indexAt(event.clientX - this.centre.x, event.clientY - this.centre.y));
  }

  private lift(event: PointerEvent): void {
    if (!this.pointed) return;
    const locked = document.pointerLockElement !== null;
    const x = locked ? this.virtual.x : event.clientX - this.centre.x, y = locked ? this.virtual.y : event.clientY - this.centre.y;
    const index = this.indexAt(x, y);
    if (index >= 0 && Math.hypot(x, y) < OUTER * this.context.scale() * 2.4) this.finish(index);
    else this.close();
  }

  // ------------------------------------------------------------------ keyboard

  private keyDown(event: KeyboardEvent): void {
    const count = this.items.length;
    const now = this.highlighted;
    const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
    if (event.key === 'Escape') this.close();
    else if (event.key === 'Tab' || event.code === this.request?.key) { if (!event.repeat) this.close(); }
    else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') this.setHighlight(now < 0 ? 0 : (now + 1) % count);
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') this.setHighlight(now < 0 ? count - 1 : (now - 1 + count) % count);
    else if (event.key === 'Home') this.setHighlight(0);
    else if (event.key === 'End') this.setHighlight(count - 1);
    else if (event.key === 'Enter' || event.key === ' ') { if (!event.repeat) this.release(); }
    else if (digit && Number(digit[1]) <= count) this.finish(Number(digit[1]) - 1);
    else return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  // ------------------------------------------------------------------ state

  /** Highlights a tool without picking it, -1 for none. */
  setHighlight(index: number): void {
    if (!this.request) return;
    const { tools, current } = this.request;
    const next = index >= 0 && index < tools.length ? index : -1;
    const shown = next >= 0 ? next : tools.findIndex((tool) => tool.id === current);
    this.items.forEach((item, i) => item.classList.toggle('sw-ring__item--on', i === next));
    this.segments.classList.toggle('sw-ring__segments--on', next >= 0);
    setText(this.label, shown >= 0 ? this.context.text(tools[shown].label) : '');
    setAttribute(this.plate, 'aria-activedescendant', next >= 0 ? this.items[next].id : null);
    if (next >= 0) {
      // Always the short way round. The first one appears in place.
      const turn = ((next * (360 / tools.length) - this.rotation + 540) % 360) - 180;
      this.rotation += turn < -180 ? turn + 360 : turn;
      this.segments.style.transition = this.highlighted < 0 ? 'opacity 0.12s' : '';
      this.segments.style.transform = `rotate(${this.rotation}deg)`;
    }
    this.highlighted = next;
  }

  /** The key or button that opened the ring was let go: picks what is highlighted, otherwise stays open for a tap. */
  release(): void {
    if (this.highlighted >= 0) this.finish(this.highlighted);
  }

  private finish(index: number): void {
    const request = this.request;
    if (!request) return;
    const { id } = request.tools[index];
    this.end();
    request.onPick(id);
    request.onClose?.(id);
  }

  /** Closes without picking. */
  close(): void {
    const request = this.request;
    if (!request) return;
    this.end();
    request.onClose?.(null);
  }

  private end(): void {
    this.request = null;
    this.element.classList.remove('sw-ring--shown');
    // The click that follows this release still belongs to the ring.
    const listening = this.listening;
    this.listening = null;
    setTimeout(() => listening?.abort(), 0);
    setTimeout(() => {
      if (this.request) return;
      this.element.hidden = true;
      this.onChange(false);
    }, 200);
    if (!this.element.contains(document.activeElement)) return;
    if (this.focusBefore?.isConnected) this.focusBefore.focus({ preventScroll: true });
    else this.plate.blur();
  }

  dispose(): void {
    this.listening?.abort();
    this.built.abort();
    this.glass?.dispose();
  }
}
