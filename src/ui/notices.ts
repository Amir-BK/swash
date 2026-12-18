/** Short lines at the bottom of the screen: the first hint, the invitation to hear the sea, and notices. */
import type { Text } from '../app/settings.ts';
import { h } from './dom.ts';
import { inputRow } from './help.ts';
import { icon, type IconName } from './icons.ts';
import { essentialLines, usualDevice } from './inputs.ts';
import { loadKeyboardLayout } from './keys.ts';
import { STRINGS } from './language.ts';
import type { HelpEntry, UiContext } from './types.ts';

const HINT_KEY = 'swash.ui.hint';
const HINT_TIME = 8000;

export interface ToastOptions {
  icon?: IconName;
  /** Milliseconds on screen. By default long enough to read it. */
  duration?: number;
  /** One button in the line, the way back from what it tells (Undo instead of "Are you sure?"). */
  action?: { label: Text; run: () => void };
}

class Line {
  readonly element: HTMLElement;
  private timer = 0;
  private gone = false;

  constructor(className: string, private readonly onGone: () => void, ...content: (Node | string)[]) {
    this.element = h('div', { class: `sw-note ${className}` }, h('div', { class: 'sw-note__glass', 'aria-hidden': 'true' }), h('div', { class: 'sw-note__content' }, ...content));
  }

  show(parent: HTMLElement, duration: number | null): this {
    parent.append(this.element);
    void this.element.offsetWidth;
    this.element.classList.add('sw-note--shown');
    if (duration !== null) this.timer = window.setTimeout(() => this.leave(), duration);
    return this;
  }

  leave(): void {
    if (this.gone) return;
    this.gone = true;
    clearTimeout(this.timer);
    this.element.classList.remove('sw-note--shown');
    setTimeout(() => { this.element.remove(); this.onGone(); }, 480);
  }
}

export class Notices {
  readonly element = h('div', { class: 'sw-notes' });
  /** Read out by screen readers, separate from the visible lines because those come and go. */
  private readonly live = h('div', { class: 'sw-hidden-text', role: 'status', 'aria-live': 'polite' });
  private toastLine: Line | null = null;
  private hintLine: Line | null = null;
  private soundLine: Line | null = null;
  private count = 0;

  constructor(private readonly context: UiContext, private readonly onChange: () => void) { this.element.append(this.live); }

  /** Any line is on the screen. */
  get isShown(): boolean { return this.count > 0; }

  private line(className: string, duration: number | null, spoken: string, ...content: (Node | string)[]): Line {
    this.count++;
    this.onChange();
    this.live.textContent = spoken;
    return new Line(className, () => { this.count--; this.onChange(); }, ...content).show(this.element, duration);
  }

  toast(text: Text | string, options: ToastOptions = {}): void {
    const words = this.context.text(text);
    this.toastLine?.leave();
    let button: HTMLButtonElement | null = null;
    if (options.action) {
      const { label, run } = options.action;
      button = h('button', { type: 'button', class: 'sw-toast__action' }, this.context.text(label));
      button.addEventListener('click', () => { line.leave(); run(); });
    }
    const line = this.line('sw-toast', options.duration ?? 1700 + words.length * 45, words, ...(options.icon ? [icon(options.icon)] : []), h('span', {}, words), ...(button ? [button] : []));
    this.toastLine = line;
  }

  /** Takes the current toast away at once. */
  dismissToast(): void {
    this.toastLine?.leave();
    this.toastLine = null;
  }

  /** The most important controls, once per browser. Returns false when they were already shown. */
  async hint(entries: readonly HelpEntry[], force = false): Promise<boolean> {
    const { storage, language } = this.context;
    if (!entries.length || (!force && storage?.getItem(HINT_KEY))) return false;
    try { storage?.setItem(HINT_KEY, '1'); } catch { /* private mode */ }
    await loadKeyboardLayout();
    const device = usualDevice();
    const lines = essentialLines(entries, device, language);
    const spoken = lines.map((line) => `${line.label}: ${[line.picture?.title ?? line.gesture, ...line.caps.map((cap) => cap.title)].filter(Boolean).join(' ')}`).join('. ');
    this.dismissHint();
    this.hintLine = this.line(`sw-hint sw-hint--${device}`, HINT_TIME, spoken, ...lines.map((line) => {
      const label = h('span', { class: 'sw-hint__label' }, line.label);
      // Short keys stand before their meaning, whole sentences after it.
      return h('span', { class: 'sw-hint__item' }, ...(device === 'touch' ? [label, inputRow(line)] : [inputRow(line), label]));
    }));
    return true;
  }

  /** An empty line that nobody hears, shown under the start screen so its glass is ready for the first real one. Returns the way back. */
  warm(): () => void {
    const line = new Line('sw-toast', () => undefined, icon('sound'), h('span', {}, ' '));
    line.element.setAttribute('aria-hidden', 'true');
    line.show(this.element, null);
    return () => line.element.remove();
  }

  dismissHint(): void {
    this.hintLine?.leave();
    this.hintLine = null;
  }

  /** Invitation to click, stays until it is taken back. With text: other words than those for the sound. */
  sound(on: boolean, text?: Text): void {
    if (on === (this.soundLine !== null)) return;
    if (!on) {
      this.soundLine?.leave();
      this.soundLine = null;
      return;
    }
    const words = this.context.text(text ?? (usualDevice() === 'touch' ? STRINGS.soundTouch : STRINGS.soundClick));
    this.soundLine = this.line('sw-sound', null, words, icon('sound'), h('span', {}, words));
  }
}
