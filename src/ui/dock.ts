/**
 * The single piece of glass in the corner. At rest it is the round button, when
 * opened the same glass grows into a panel. Springs keep the movement
 * interruptible: closing halfway through opening simply turns around.
 */
import { clamp, h, setAttribute, uniqueId } from './dom.ts';
import { Glass } from './glass.ts';
import { icon } from './icons.ts';
import { keepFocus } from './controls/row.ts';
import { STRINGS } from './language.ts';
import { FrameLoop, Spring, type SpringShape } from './spring.ts';
import { Tooltip } from './tooltip.ts';
import type { UiContext } from './types.ts';

/** Diameter of the button, twice the corner radius of the panel so that both share their curve. */
export const KNOB = 44;

const OPENING: [SpringShape, SpringShape] = [{ stiffness: 460, damping: 35 }, { stiffness: 340, damping: 30 }];
const CLOSING: [SpringShape, SpringShape] = [{ stiffness: 560, damping: 46 }, { stiffness: 640, damping: 50 }];

/** From this distance in pixels the button comes out of hiding. */
const REACH = 190;
const LINGER = 1600;

/** Content that can be shown on the glass. */
export interface Page {
  readonly element: HTMLElement;
  /** Called right before the page becomes visible. */
  enter(): void;
  /** Element that takes the focus when the page was opened with the keyboard. */
  readonly start: HTMLElement | null;
}

export interface DockEvents {
  /** The keys X and Escape work and may be shown. */
  readonly keys: boolean;
  toggle(byKeyboard: boolean): void;
  /** The glass appeared on the screen or left it. */
  awake(on: boolean): void;
}

export class Dock {
  readonly element: HTMLElement;
  readonly button: HTMLButtonElement;
  page: Page | null = null;
  private readonly glass: Glass;
  private readonly tooltip: Tooltip;
  private readonly view = h('div', { class: 'sw-view' });
  private readonly width = new Spring(KNOB, OPENING[0]);
  private readonly height = new Spring(KNOB, OPENING[1]);
  private readonly motion = new FrameLoop((dt) => this.move(dt));
  private awake = false;
  private sleepTimer = 0;
  private centre = { x: 0, y: 0 };
  private awakeUntil = 0;

  constructor(private readonly context: UiContext, definitions: SVGSVGElement, private readonly events: DockEvents) {
    this.glass = new Glass(definitions, { radius: KNOB / 2, className: 'sw-dock__glass' });
    this.view.id = uniqueId('view');
    this.button = h('button', {
      class: 'sw-dock__button', type: 'button', 'aria-label': context.text(STRINGS.settings), 'aria-expanded': 'false', 'aria-controls': this.view.id,
    }, icon('tune', 'sw-icon sw-dock__tune'), icon('close', 'sw-icon sw-dock__close'));
    this.view.hidden = true;
    this.tooltip = new Tooltip(context.signal);
    this.tooltip.attach(this.button, () => context.text(this.page ? STRINGS.close : STRINGS.settings), () => (events.keys ? (this.page ? 'Esc' : 'X') : undefined), 'left');
    this.element = h('div', { class: 'sw-dock' }, this.glass.element, this.button, this.view, this.tooltip.element);
    this.resize(KNOB, KNOB);

    const { signal } = context;
    keepFocus(this.button, signal);
    this.button.addEventListener('click', (event) => events.toggle(event.detail === 0), { signal });
    this.button.addEventListener('focus', () => { if (this.button.matches(':focus-visible')) this.wake(); }, { signal });
    this.button.addEventListener('blur', () => this.doze(), { signal });
    // Distance to the button decides, no hover area that would lie over the scene.
    addEventListener('pointermove', (event) => this.notice(event), { signal, passive: true });
  }

  get isOpen(): boolean { return this.page !== null; }
  /** Any of the glass is visible. */
  get isAwake(): boolean { return this.awake; }

  /** Positions are read once per resize and never while the pointer moves. */
  measure(): void {
    const box = this.button.getBoundingClientRect();
    this.centre = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  }

  private notice(event: PointerEvent): void {
    if (this.page || document.pointerLockElement) return;
    const distance = Math.hypot(event.clientX - this.centre.x, event.clientY - this.centre.y);
    // A drag in the scene may pass by without waking the button.
    if (distance < REACH * this.context.scale() && event.buttons === 0) this.wake();
  }

  /** Shows the button for a while, at least `ms`. */
  wake(ms = LINGER): void {
    const until = performance.now() + ms;
    if (this.awake && until < this.awakeUntil + 250) return;
    this.awakeUntil = Math.max(this.awakeUntil, until);
    this.rise();
    clearTimeout(this.sleepTimer);
    this.sleepTimer = window.setTimeout(() => this.doze(), this.awakeUntil - performance.now());
  }

  private rise(): void {
    if (this.awake) return;
    this.awake = true;
    // The right variant of the glass has to be in place before it appears.
    this.events.awake(true);
    this.element.classList.add('sw-dock--awake');
  }

  private doze(): void {
    if (this.page || this.button.matches(':focus-visible') || performance.now() < this.awakeUntil - 20) return;
    this.awake = false;
    this.element.classList.remove('sw-dock--awake');
    this.events.awake(false);
  }

  /** Shows a page; `instant` puts the glass at its size at once, for an interface that was just built again. */
  open(page: Page, instant = false): void {
    const before = this.page;
    if (before === page) return;
    const opening = before === null;
    this.page = page;
    this.tooltip.hide();
    this.rise();
    this.view.hidden = false;
    before?.element.classList.remove('sw-page--shown');
    if (page.element.parentNode !== this.view) this.view.append(page.element);
    page.element.hidden = false;
    page.enter();
    this.element.classList.add('sw-dock--open');
    setAttribute(this.button, 'aria-expanded', 'true');
    setAttribute(this.button, 'aria-label', this.context.text(STRINGS.closeSettings));
    if (opening) [this.width.shape, this.height.shape] = OPENING;
    this.fit();
    if (instant) {
      this.motion.stop();
      this.width.jump(this.width.target);
      this.height.jump(this.height.target);
      this.finish();
      page.element.classList.add('sw-page--shown');
    }
    // The class starts the fade, which needs a first style without it.
    else requestAnimationFrame(() => { if (this.page === page) page.element.classList.add('sw-page--shown'); });
    if (before) window.setTimeout(() => { if (this.page !== before) before.element.hidden = true; }, 160);
  }

  close(): void {
    if (!this.page) return;
    this.page.element.classList.remove('sw-page--shown');
    this.page = null;
    this.tooltip.hide();
    this.element.classList.remove('sw-dock--open');
    setAttribute(this.button, 'aria-expanded', 'false');
    setAttribute(this.button, 'aria-label', this.context.text(STRINGS.settings));
    [this.width.shape, this.height.shape] = CLOSING;
    this.width.target = this.height.target = KNOB;
    this.awakeUntil = 0;
    this.wake();
    this.run();
  }

  /** Moves the glass to the size of the current page. Call after its content changed. */
  fit(): void {
    if (!this.page) return;
    this.width.target = this.page.element.offsetWidth;
    this.height.target = this.page.element.offsetHeight;
    this.run();
  }

  private run(): void {
    if (this.context.reducedMotion()) {
      this.width.jump(this.width.target);
      this.height.jump(this.height.target);
      this.finish();
    } else this.motion.start();
  }

  private move(dt: number): boolean {
    const a = this.width.step(dt), b = this.height.step(dt);
    if (a || b) this.resize(this.width.value, this.height.value);
    else this.finish();
    return a || b;
  }

  private finish(): void {
    this.resize(this.width.value, this.height.value);
    if (this.page) return;
    // Nothing of the closed panel stays in the render tree.
    this.view.hidden = true;
    for (const child of this.view.children) (child as HTMLElement).hidden = true;
  }

  private resize(width: number, height: number): void {
    const w = clamp(width, KNOB * 0.9, 1e4), t = clamp(height, KNOB * 0.9, 1e4);
    this.glass.resize(w, t);
    this.view.style.width = `${w.toFixed(2)}px`;
    this.view.style.height = `${t.toFixed(2)}px`;
  }

  dispose(): void {
    this.motion.stop();
    clearTimeout(this.sleepTimer);
    this.glass.dispose();
  }
}
