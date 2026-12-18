/**
 * Read-out of the timings and of the picture, shown by the setting 'stats' or the T key, also while H hides the rest
 * of the interface. Fixed layout: three columns (label, value, a few words), rows that stay once they exist, and
 * columns wide enough for their longest content, so that only digits and words change and nothing jumps. It is fed
 * while hidden too and shows the latest values as soon as it appears.
 */
import type { Text } from '../app/settings.ts';
import { h, setText } from './dom.ts';
import type { UiContext } from './types.ts';

export interface StatsValue {
  id: string;
  label: Text | string;
  /** Numbers are milliseconds and read "2,5 ms"; words stand as they are. */
  value: number | Text | string;
  /** A few words after the value, such as the size in pixels. */
  detail?: Text | string;
  /** A share of the row above: indented and quieter. */
  part?: boolean;
}

export interface StatsFrame {
  fps: number;
  /** Mean milliseconds between frames, next to the frame rate. */
  interval?: number;
  /** A few words after them: the display's rate. */
  display?: Text | string;
  values?: StatsValue[];
}

export class Stats {
  readonly element = h('div', { class: 'sw-stats', 'aria-hidden': 'true' });
  private readonly fps = h('span', { class: 'sw-stats__fps' });
  private readonly interval = h('span', { class: 'sw-stats__value' });
  private readonly display = h('span', { class: 'sw-stats__detail' });
  private readonly rows = new Map<string, { value: HTMLElement; detail: HTMLElement }>();
  private shown = false;
  private last: StatsFrame | null = null;

  constructor(private readonly context: UiContext) {
    this.element.append(this.fps, this.interval, this.display);
    this.element.hidden = true;
    context.signal.addEventListener('abort', context.settings.on('stats', () => this.toggle(context.settings.get('stats')), true));
  }

  private toggle(on: boolean): void {
    this.shown = on;
    if (on && this.last) this.show(this.last);
    this.element.hidden = !on;
  }

  /** Cheap to call at any rate: while the read-out is off it only keeps the frame. */
  update(frame: StatsFrame): void {
    this.last = frame;
    if (this.shown) this.show(frame);
  }

  private show(frame: StatsFrame): void {
    const { context } = this;
    setText(this.fps, `${Math.round(frame.fps)} fps`);
    setText(this.interval, frame.interval === undefined ? '' : this.ms(frame.interval));
    setText(this.display, frame.display === undefined ? '' : context.text(frame.display));
    for (const { id, label, value, detail, part } of frame.values ?? []) {
      let cells = this.rows.get(id);
      if (!cells) {
        cells = { value: h('span', { class: 'sw-stats__value' }), detail: h('span', { class: 'sw-stats__detail' }) };
        this.rows.set(id, cells);
        this.element.append(h('span', { class: part ? 'sw-stats__label sw-stats__label--part' : 'sw-stats__label' }, context.text(label)), cells.value, cells.detail);
      }
      setText(cells.value, typeof value === 'number' ? this.ms(value) : context.text(value));
      setText(cells.detail, detail === undefined ? '' : context.text(detail));
    }
  }

  private ms(value: number): string {
    const digits = value.toFixed(1);
    return `${this.context.language === 'de' ? digits.replace('.', ',') : digits} ms`;
  }
}
