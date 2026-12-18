/** The controls of the scene on one page, built from the input map. */
import type { Page } from './dock.ts';
import { arrowTarget, keepFocus } from './controls/row.ts';
import { h, markOverflow, setAttribute } from './dom.ts';
import { icon } from './icons.ts';
import { helpLines, usualDevice, usefulDevices, type HelpLine } from './inputs.ts';
import { loadKeyboardLayout } from './keys.ts';
import { STRINGS } from './language.ts';
import type { HelpDevice, HelpEntry, UiContext } from './types.ts';

/** Draws what to press. Keys that belong together, such as W A S D, stand close. */
export function inputRow(line: HelpLine): HTMLElement {
  const row = h('span', { class: 'sw-keys' });
  const picture = line.picture && h('span', { class: 'sw-keys__picture', 'aria-hidden': line.gesture ? 'true' : null, role: line.gesture ? null : 'img', 'aria-label': line.gesture ? null : line.picture.title }, icon(line.picture.icon));
  // Picture and words wrap as one, so a long description never leaves its picture alone on a line.
  if (line.gesture) row.append(h('span', { class: 'sw-keys__how' }, ...(picture ? [picture] : []), h('span', { class: 'sw-keys__gesture' }, line.gesture)));
  else if (picture) row.append(picture);
  if (line.caps.length) {
    row.append(h('span', { class: 'sw-keys__caps' }, ...line.caps.map((cap) => (cap.icon
      ? h('kbd', { class: 'sw-key sw-key--picture', role: 'img', 'aria-label': cap.title }, icon(cap.icon))
      : h('kbd', { class: 'sw-key' }, cap.text)))));
  }
  return row;
}

export class HelpPage implements Page {
  readonly element: HTMLElement;
  readonly start: HTMLElement;
  private readonly list = h('div', { class: 'sw-help__list', tabindex: 0, role: 'tabpanel' });
  private readonly tabs = h('div', { class: 'sw-help__tabs', role: 'tablist' });
  private entries: readonly HelpEntry[] = [];
  private device: HelpDevice | null = null;

  constructor(private readonly context: UiContext, private readonly own: HelpEntry[], onBack: () => void, private readonly onResize: () => void) {
    const back = h('button', { class: 'sw-back', type: 'button', 'aria-label': context.text(STRINGS.back) }, icon('back'));
    keepFocus(back, context.signal);
    back.addEventListener('click', onBack, { signal: context.signal });
    this.tabs.addEventListener('keydown', (event) => {
      const options = [...this.tabs.children] as HTMLElement[];
      const next = arrowTarget(event, options.indexOf(document.activeElement as HTMLElement), options.length);
      if (next === null) return;
      event.preventDefault();
      event.stopPropagation();
      options[next].click();
      (this.tabs.children[next] as HTMLElement).focus();
    }, { signal: context.signal });
    this.element = h('section', { class: 'sw-page sw-help', 'aria-label': context.text(STRINGS.help) },
      h('header', { class: 'sw-head sw-help__head' }, back, h('h2', { class: 'sw-title' }, context.text(STRINGS.help))), this.tabs, this.list);
    this.list.addEventListener('scroll', () => markOverflow(this.list), { signal: context.signal, passive: true });
    this.start = back;
  }

  setEntries(entries: readonly HelpEntry[]): void {
    this.entries = entries;
    if (this.element.isConnected && !this.element.hidden) this.render();
  }

  /** Called right before the page appears, so it always matches the device in use. */
  enter(): void {
    this.device = null;
    this.render();
    this.list.scrollTop = 0;
    const { entries } = this;
    void loadKeyboardLayout().then(() => { if (this.entries === entries && !this.element.hidden) this.render(); });
  }

  private render(): void {
    const { context } = this;
    const devices = usefulDevices(this.entries);
    const usual = usualDevice();
    const device = this.device ?? (devices.includes(usual) ? usual : devices[0]);
    const names = { mouse: STRINGS.byMouse, touch: STRINGS.byTouch, gamepad: STRINGS.byGamepad };
    this.tabs.hidden = devices.length < 2;
    this.tabs.replaceChildren(...devices.map((id) => {
      const tab = h('button', { class: 'sw-tab', type: 'button', role: 'tab', 'aria-selected': String(id === device), tabindex: id === device ? 0 : -1 }, context.text(names[id]));
      keepFocus(tab, context.signal);
      tab.addEventListener('click', () => { this.device = id; this.render(); });
      return tab;
    }));
    const lines = helpLines(device === 'mouse' ? [...this.entries, ...this.own] : this.entries, device, context.language);
    const groups: HTMLElement[] = [];
    let group: string | undefined;
    for (const line of lines) {
      if (!groups.length || line.group !== group) groups.push(h('dl', { class: 'sw-help__group' }));
      group = line.group;
      groups[groups.length - 1].append(h('div', { class: 'sw-help__line' }, h('dt', {}, line.label), h('dd', {}, inputRow(line))));
    }
    this.list.replaceChildren(...groups);
    setAttribute(this.list, 'aria-label', context.text(names[device]));
    this.resized();
  }

  /** Call when the space for the page may have changed. */
  resized(): void {
    if (!this.element.isConnected || this.element.hidden) return;
    markOverflow(this.list);
    this.onResize();
  }
}
