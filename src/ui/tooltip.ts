/** One small label for icon buttons: the name and its key. Shared by all buttons of a page. */
import { h, setText, uniqueId } from './dom.ts';

const DELAY = 350;

export class Tooltip {
  readonly element = h('div', { class: 'sw-tip', role: 'tooltip', id: uniqueId('tip') });
  private readonly label = h('span');
  private readonly key = h('kbd', { class: 'sw-key' });
  private timer = 0;
  private owner: HTMLElement | null = null;
  private readonly texts = new WeakMap<HTMLElement, { label: () => string; key?: () => string | undefined; side: 'top' | 'left' }>();

  constructor(private readonly signal: AbortSignal) { this.element.append(this.label, this.key); }

  attach(button: HTMLElement, label: () => string, key?: () => string | undefined, side: 'top' | 'left' = 'top'): void {
    const { signal } = this;
    this.texts.set(button, { label, key, side });
    button.addEventListener('pointerenter', (event) => { if (event.pointerType !== 'touch') this.request(button, DELAY); }, { signal });
    button.addEventListener('pointerleave', () => this.hide(button), { signal });
    button.addEventListener('focus', () => { if (button.matches(':focus-visible')) this.request(button, 0); }, { signal });
    button.addEventListener('blur', () => this.hide(button), { signal });
  }

  private request(button: HTMLElement, delay: number): void {
    clearTimeout(this.timer);
    // Moving on to the neighbour needs no second waiting time.
    this.timer = window.setTimeout(() => this.show(button), this.owner ? 0 : delay);
  }

  /** Shows the label at once, also used when its text changes. */
  show(button: HTMLElement): void {
    const text = this.texts.get(button);
    const frame = this.element.offsetParent as HTMLElement | null;
    if (!text || !frame) return;
    this.owner = button;
    setText(this.label, text.label());
    const key = text.key?.();
    this.key.hidden = !key;
    setText(this.key, key ?? '');
    let x = button.offsetWidth / 2, y = 0;
    for (let at: HTMLElement | null = button; at && at !== frame; at = at.offsetParent as HTMLElement | null) { x += at.offsetLeft; y += at.offsetTop; }
    const { offsetWidth: width, offsetHeight: height } = this.element;
    if (text.side === 'left') {
      x -= button.offsetWidth / 2 + width + 4;
      y += (button.offsetHeight - height) / 2;
    } else {
      x = Math.min(frame.clientWidth - width - 12, Math.max(12, x - width / 2));
      y -= height + 2;
    }
    this.element.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
    this.element.classList.add('sw-tip--shown');
  }

  hide(button?: HTMLElement): void {
    if (button && this.owner !== button) { clearTimeout(this.timer); return; }
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => { this.owner = null; this.element.classList.remove('sw-tip--shown'); }, button ? 60 : 0);
  }
}
