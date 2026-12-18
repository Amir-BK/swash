import type { SettingKey, ToggleDef } from '../../app/settings.ts';
import { h, setAttribute } from '../dom.ts';
import { keepFocus, type Row, type RowHost } from './row.ts';

/** A switch drawn as a very short slider. */
export class Toggle implements Row {
  readonly element: HTMLButtonElement;

  constructor(readonly key: SettingKey, def: ToggleDef, private readonly host: RowHost) {
    this.element = h('button', { class: 'sw-row sw-toggle', type: 'button', role: 'switch', title: def.hint ? host.text(def.hint) : null },
      h('span', { class: 'sw-label' }, host.text(def.label)),
      h('span', { class: 'sw-switch', 'aria-hidden': 'true' }, h('i', { class: 'sw-switch__fill' }), h('i', { class: 'sw-switch__knob' })));
    keepFocus(this.element, host.signal);
    this.element.addEventListener('click', () => host.settings.set(key, !host.settings.get(key) as never), { signal: host.signal });
    this.refresh();
  }

  refresh(): void { setAttribute(this.element, 'aria-checked', String(Boolean(this.host.settings.get(this.key)))); }
}
