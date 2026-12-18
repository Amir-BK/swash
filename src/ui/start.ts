/**
 * Start screen: the word on a pane of dark glass over a dusk sea, its waterline filling up while the beach is being built.
 * Everything that moves here is a transform or an opacity, which the compositor keeps smooth while shaders compile.
 */
import type { Text } from '../app/settings.ts';
import { clamp, fromMarkup, h, setAttribute, setText, uniqueId, wait } from './dom.ts';
import { Glass } from './glass.ts';
import { STRINGS } from './language.ts';
import type { UiContext } from './types.ts';
import { LINE, waterline, wordmark } from './wordmark.ts';

/**
 * Lower edge of a sheet of water on sand: lobes that ran up side by side, with
 * sharp notches where they meet. A fainter line above it is the film left behind.
 */
const LOBES = 'C34 846 112 858 164 826C172 820 180 820 187 827C236 882 362 898 438 838C446 831 455 832 462 838C502 872 566 874 608 842C615 836 623 837 630 844C692 914 862 910 926 834C932 827 940 828 946 834C960 846 982 852 1000 850';
const TRAIL = 'C40 806 108 812 160 790C171 784 180 786 190 792C250 838 350 846 432 800C445 792 456 794 466 800C506 828 560 828 604 804C614 797 624 800 634 806C700 858 852 856 920 794C931 786 941 788 950 794C964 802 982 806 1000 805';

function sheet(className: string, strength: number, flip: boolean): SVGSVGElement {
  const id = uniqueId('sheet');
  const flipped = flip ? ' transform="matrix(-1 0 0 1 1000 0)"' : '';
  return fromMarkup(`<svg class="${className}" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true"><defs>
    <linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="0" y2="910"><stop offset=".84" stop-color="#0b1216" stop-opacity="${strength}"/><stop offset=".93" stop-color="#0c181d" stop-opacity="${strength * 0.8}"/><stop offset="1" stop-color="#17343c" stop-opacity="${strength * 0.5}"/></linearGradient></defs>
    <g${flipped} fill="none" stroke="#eef6f4"><path d="M0 0V820${LOBES}V0z" fill="url(#${id})" stroke="none"/>
    <path d="M0 784${TRAIL}" stroke-opacity="${strength * 0.22}" vector-effect="non-scaling-stroke"/>
    <path d="M0 820${LOBES}" stroke-opacity="${strength * 0.8}" stroke-width="1.6" vector-effect="non-scaling-stroke"/></g></svg>`);
}

/** Dusk over the water: a glow low on the screen and three broad patches of light that drift slowly, so that the glass has something to bend. */
function sky(): HTMLElement {
  return h('div', { class: 'sw-start__sky', 'aria-hidden': 'true' },
    h('span', { class: 'sw-start__glow' }), h('span', { class: 'sw-start__light sw-start__light--a' }),
    h('span', { class: 'sw-start__light sw-start__light--b' }), h('span', { class: 'sw-start__light sw-start__light--c' }));
}

export class StartScreen {
  readonly element: HTMLElement;
  private readonly outer = h('div', { class: 'sw-start__window' });
  private readonly inner = h('div', { class: 'sw-start__pane' });
  private readonly label = h('p', { class: 'sw-start__label' });
  private readonly percent = h('span', { class: 'sw-start__percent' });
  private readonly glass: Glass;
  private progress = 0;

  constructor(private readonly context: UiContext, definitions: SVGSVGElement) {
    const bright = waterline();
    // The bright line is uncovered by two opposite shifts. Those run on the compositor and stay smooth while shaders compile.
    this.outer.style.left = `${LINE.left * 100}%`;
    this.outer.style.width = `${LINE.width * 100}%`;
    bright.style.width = `${100 / LINE.width}%`;
    bright.style.left = `${(-LINE.left / LINE.width) * 100}%`;
    this.inner.append(bright);
    this.outer.append(this.inner);
    this.glass = new Glass(definitions, { radius: 28, className: 'sw-start__glass' });
    const card = h('div', { class: 'sw-start__mark' }, this.glass.element,
      h('div', { class: 'sw-start__body' },
        h('div', { class: 'sw-start__word' }, wordmark(), waterline(), this.outer),
        h('div', { class: 'sw-start__status' }, h('span', { class: 'sw-start__dot' }), this.label, this.percent)));
    // The rim of the glass wants its size once; the card has a fixed width and a height that follows its content.
    const size = new ResizeObserver(() => this.glass.resize(card.offsetWidth, card.offsetHeight, false));
    size.observe(card);
    context.signal.addEventListener('abort', () => size.disconnect());
    this.element = h('div', { class: 'sw-start', role: 'progressbar', 'aria-label': context.text(STRINGS.loading), 'aria-valuemin': 0, 'aria-valuemax': 100 },
      sheet('sw-start__film', 0.5, true),
      h('div', { class: 'sw-start__water' }, sheet('sw-start__sheet', 1, false), sky()),
      card);
    this.setProgress(0);
  }

  /** Progress 0..1, never runs backwards. The label says what is happening. */
  setProgress(value: number, label?: Text | string): void {
    this.progress = Math.max(this.progress, clamp(value || 0, 0, 1));
    const rest = (1 - this.progress) * 100;
    this.outer.style.transform = `translateX(${(-rest).toFixed(2)}%)`;
    this.inner.style.transform = `translateX(${rest.toFixed(2)}%)`;
    const percent = Math.round(this.progress * 100);
    setText(this.percent, this.context.language === 'de' ? `${percent} %` : `${percent}%`);
    setAttribute(this.element, 'aria-valuenow', String(percent));
    if (label === undefined) return;
    const words = this.context.text(label);
    setText(this.label, words);
    setAttribute(this.element, 'aria-valuetext', words ? `${percent} %, ${words}` : `${percent} %`);
  }

  /** Finishes the line, then the dark water runs off and uncovers the beach. */
  async leave(): Promise<void> {
    const calm = this.context.reducedMotion();
    this.setProgress(1);
    await wait(calm ? 120 : 650);
    this.element.classList.add('sw-start--leaving');
    await wait(calm ? 480 : 2600);
    this.element.remove();
  }
}
