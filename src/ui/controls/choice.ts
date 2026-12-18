import type { ChoiceDef, SettingKey } from '../../app/settings.ts';
import { h, setAttribute, uniqueId } from '../dom.ts';
import { arrowTarget, keepFocus, type Row, type RowHost } from './row.ts';

/** A few words on a line. The bright part of the line lies under the chosen one. */
export class Choice implements Row {
  readonly element: HTMLElement;
  private readonly options: HTMLButtonElement[];
  private readonly marker = h('i', { class: 'sw-choice__marker', 'aria-hidden': 'true' });

  constructor(readonly key: SettingKey, private readonly def: ChoiceDef, private readonly host: RowHost) {
    const label = uniqueId('label');
    const { signal } = host;
    this.options = def.options.map((option, index) => {
      const button = h('button', { class: 'sw-choice__option', type: 'button', role: 'radio' }, host.text(option.label));
      keepFocus(button, signal);
      button.addEventListener('click', () => this.choose(index), { signal });
      return button;
    });
    this.element = h('div', { class: 'sw-row sw-choice', role: 'radiogroup', 'aria-labelledby': label, title: def.hint ? host.text(def.hint) : null },
      h('span', { class: 'sw-label', id: label }, host.text(def.label)),
      h('div', { class: 'sw-choice__line', style: `--sw-count: ${def.options.length}` }, ...this.options, this.marker));
    this.element.addEventListener('keydown', (event) => {
      const next = arrowTarget(event, this.index, this.options.length);
      if (next === null) return;
      event.preventDefault();
      event.stopPropagation();
      this.choose(next);
      this.options[next].focus();
    }, { signal });
    this.refresh();
  }

  private get index(): number { return Math.max(0, this.def.options.findIndex((o) => o.id === this.host.settings.get(this.key))); }
  private choose(index: number): void { this.host.settings.set(this.key, this.def.options[index].id as never); }

  refresh(): void {
    const index = this.index;
    this.options.forEach((option, i) => {
      setAttribute(option, 'aria-checked', String(i === index));
      setAttribute(option, 'tabindex', i === index ? '0' : '-1');
    });
    this.marker.style.transform = `translateX(${index * 100}%)`;
  }
}
