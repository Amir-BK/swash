/**
 * The pause menu of the ego controls: it comes up when the mouse has been given back (Escape, another window) and
 * nothing else is open. The picture behind it stands still and is not drawn again, so the app does next to nothing
 * meanwhile. A click on "Carry on", or anywhere beside the glass, captures the mouse again and goes on.
 *
 * Browsers let a page capture the mouse only during a click or a key press, and Chrome not at all for about a
 * second after the visitor gave it back with Escape: a click that comes too early is answered with a note to try
 * again, instead of nothing.
 */
import { SETTINGS, type Text } from '../app/settings.ts';
import { Choice } from './controls/choice.ts';
import { h, setText } from './dom.ts';
import { languageSwitch } from './controls/language.ts';
import { Glass } from './glass.ts';
import { icon, type IconName } from './icons.ts';
import { STRINGS } from './language.ts';
import type { UiContext } from './types.ts';

export interface PauseActions {
  /** Captures the mouse and goes on; resolves to whether the browser allowed it. */
  resume(): Promise<boolean>;
  settings(byKeyboard: boolean): void;
  help(byKeyboard: boolean): void;
  photo?(): void;
  fullscreen?(): void;
}

interface Item { id: string; icon: IconName; label: () => Text; key?: string; run(byKeyboard: boolean): void }

export class PauseMenu {
  readonly element: HTMLElement;
  private readonly card = h('div', { class: 'sw-pause__card', role: 'dialog', 'aria-modal': 'true' });
  private readonly note = h('p', { class: 'sw-pause__note', role: 'status', 'aria-live': 'polite' });
  private readonly resumeButton: HTMLButtonElement;
  private readonly glass: Glass;
  private readonly buttons = new Map<string, HTMLButtonElement>();
  private open = false;
  private asking = false;

  constructor(private readonly context: UiContext, definitions: SVGSVGElement, private readonly actions: PauseActions, private readonly onChange: () => void) {
    const { signal } = context;
    const say = (text: Text): string => context.text(text);
    this.glass = new Glass(definitions, { radius: 22, className: 'sw-pause__glass' });
    const title = h('h2', { class: 'sw-pause__title', id: 'sw-pause-title' }, say(STRINGS.pause));
    this.card.setAttribute('aria-labelledby', 'sw-pause-title');
    this.resumeButton = h('button', { class: 'sw-pause__resume', type: 'button' }, icon('play'), h('span', {}, say(STRINGS.resume)));
    this.resumeButton.addEventListener('click', () => void this.resume(), { signal });

    const items: Item[] = [
      { id: 'settings', icon: 'tune', label: () => STRINGS.settings, key: 'X', run: (k) => actions.settings(k) },
      { id: 'help', icon: 'help', label: () => STRINGS.controls, run: (k) => actions.help(k) },
    ];
    if (actions.photo) items.push({ id: 'photo', icon: 'photo', label: () => STRINGS.photoMode, key: 'P', run: () => actions.photo?.() });
    if (actions.fullscreen) items.push({ id: 'fullscreen', icon: 'fullscreen', label: () => (document.fullscreenElement ? STRINGS.leaveFullscreen : STRINGS.fullscreen), run: () => actions.fullscreen?.() });
    const list = h('div', { class: 'sw-pause__list' }, ...items.map((item) => {
      const button = h('button', { class: 'sw-pause__item', type: 'button' },
        icon(item.icon), h('span', { class: 'sw-pause__label' }, say(item.label())), item.key ? h('kbd', { class: 'sw-key' }, item.key) : '');
      button.addEventListener('click', (event) => item.run(event.detail === 0), { signal });
      this.buttons.set(item.id, button);
      return button;
    }));
    const hint = h('p', { class: 'sw-pause__hint' }, say(STRINGS.pauseHint));
    // The place: choosing the other one loads the page anew for it (main.ts).
    const place = new Choice('scene', SETTINGS.scene, { ...context, scrub: () => undefined, scrollable: () => false }).element;
    place.classList.add('sw-pause__place');
    this.card.append(this.glass.element, h('div', { class: 'sw-pause__content' }, h('div', { class: 'sw-pause__top' }, title, languageSwitch(context)), this.resumeButton, list, place, this.note, hint));
    this.element = h('div', { class: 'sw-pause', hidden: true }, this.card);
    // A click beside the glass goes on as well, as in games: the picture is right there.
    this.element.addEventListener('click', (event) => { if (event.target === this.element) void this.resume(); }, { signal });
    this.element.addEventListener('keydown', (event) => this.trap(event), { signal });
    document.addEventListener('fullscreenchange', () => {
      const button = this.buttons.get('fullscreen');
      const label = button?.querySelector('.sw-pause__label');
      if (label) setText(label as HTMLElement, say(document.fullscreenElement ? STRINGS.leaveFullscreen : STRINGS.fullscreen));
    }, { signal });
  }

  get isOpen(): boolean { return this.open; }

  /** `focus`: the keyboard moves to "Carry on", so that Enter or Space goes on. */
  show(focus = true): void {
    if (this.open) return;
    this.open = true;
    setText(this.note, '');
    this.element.hidden = false;
    // The glass is sized once it is laid out; the class then fades it in.
    const { width, height } = this.card.getBoundingClientRect();
    this.glass.resize(width, height, false);
    void this.element.offsetWidth;
    this.element.classList.add('sw-pause--shown');
    if (focus) this.resumeButton.focus({ preventScroll: true });
    this.onChange();
  }

  hide(): void {
    if (!this.open) return;
    this.open = false;
    this.element.classList.remove('sw-pause--shown');
    if (this.element.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    window.setTimeout(() => { if (!this.open) { this.element.hidden = true; this.onChange(); } }, 220);
  }

  private async resume(): Promise<void> {
    if (this.asking) return;
    this.asking = true;
    setText(this.note, '');
    const ok = await this.actions.resume().catch(() => false);
    this.asking = false;
    if (!ok && this.open) setText(this.note, this.context.text(STRINGS.resumeAgain));
  }

  /** Tab stays inside the menu while it is up. */
  private trap(event: KeyboardEvent): void {
    if (event.key !== 'Tab') return;
    const all = [this.resumeButton, ...this.buttons.values(), ...this.card.querySelectorAll<HTMLButtonElement>('.sw-choice__option[aria-checked="true"], .sw-lang__option[aria-checked="true"]')];
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    const next = (at + (event.shiftKey ? all.length - 1 : 1) + all.length) % all.length;
    event.preventDefault();
    all[at < 0 ? 0 : next].focus({ preventScroll: true });
  }

  dispose(): void { this.glass.dispose(); }
}
