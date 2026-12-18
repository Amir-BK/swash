import type { RangeDef } from '../../app/settings.ts';
import { h } from '../dom.ts';

/** The visible part of a slider. Positions run from 0 to 1 over its full width. */
export interface Track {
  readonly element: HTMLElement;
  show(position: number, value: number): void;
}

/** A hairline whose bright part ends at the knob. Ranges around zero fill from zero. */
export class LineTrack implements Track {
  readonly element: HTMLElement;
  private readonly fill = h('i', { class: 'sw-line__fill' });
  private readonly knob = h('i', { class: 'sw-line__carrier' }, h('i', { class: 'sw-line__knob' }));
  private readonly notch = h('i', { class: 'sw-line__carrier' }, h('i', { class: 'sw-line__notch' }));
  private readonly origin: number;
  private readonly home: number;

  constructor(def: RangeDef) {
    const at = (v: number): number => (v - def.min) / (def.max - def.min);
    this.origin = def.min < 0 && def.max > 0 ? at(0) : 0;
    this.home = at(def.value);
    this.notch.style.transform = `translateX(${(this.home * 100).toFixed(3)}%)`;
    this.element = h('span', { class: 'sw-line', 'aria-hidden': 'true' }, this.notch, this.fill, this.knob);
  }

  show(position: number): void {
    const low = Math.min(position, this.origin), span = Math.abs(position - this.origin);
    this.fill.style.transform = `translateX(${(low * 100).toFixed(3)}%) scaleX(${span.toFixed(5)})`;
    this.knob.style.transform = `translateX(${(position * 100).toFixed(3)}%)`;
    // The notch marks the default and would only disturb right under the knob.
    this.notch.classList.toggle('sw-line__carrier--covered', Math.abs(position - this.home) < 0.035);
  }
}
