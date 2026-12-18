/** The time of day as a small panorama: one whole day from midnight to midnight, the sun on its real path. */
import type { RangeDef, SettingKey } from '../../app/settings.ts';
import { sunAt } from '../../app/sun.ts';
import { css, mix, phaseAt, skyAt, skyFor, type Rgb, type Sky } from '../daylight.ts';
import { fromMarkup, h, lerp, smoothstep } from '../dom.ts';
import { STRINGS } from '../language.ts';
import type { RowHost } from './row.ts';
import { Slider } from './slider.ts';
import type { Track } from './track.ts';

const HEIGHT = 50;
const HORIZON = 32;
const RISE = 24.5;

/** Height of the sun on the picture. The part below the horizon is flattened, without a kink at the waterline. */
function heightAt(hour: number): number {
  const s = Math.sin((sunAt(hour).elevation * Math.PI) / 180);
  return HORIZON - RISE * (s > 0 ? s : -0.46 * Math.tanh(-s / 0.46));
}

/** Real twilight would be a few pixels wide. Low sun and dusk are stretched so that all four parts of the day can be seen. */
function paintedSky(hour: number): Sky {
  const { elevation } = sunAt(hour);
  return skyFor(elevation * lerp(0.36, 1, smoothstep(12, 62, Math.abs(elevation))), hour < 12);
}

const STOPS = Array.from({ length: 49 }, (_, i) => i / 2);
const gradient = (pick: (sky: Sky) => Rgb): string => `linear-gradient(90deg, ${STOPS.map((hour) => `${css(pick(paintedSky(hour)))} ${((hour / 24) * 100).toFixed(2)}%`).join(', ')})`;

class DayTrack implements Track {
  readonly element: HTMLElement;
  private readonly carrier: HTMLElement;

  constructor(private readonly def: RangeDef) {
    const width = 276;
    const points = Array.from({ length: 241 }, (_, i) => [(i / 240) * width, heightAt(i / 10)] as const);
    const trace = (part: typeof points): string => part.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(2)}`).join('');
    const noon = points.length / 2;
    const drawing = fromMarkup(`<svg class="sw-day__path" viewBox="0 0 ${width} ${HEIGHT}" preserveAspectRatio="none">
      <path class="sw-day__horizon" d="M0 ${HORIZON}H${width}"/>
      <path class="sw-day__under" d="${trace(points.filter(([, y], i) => y > HORIZON && i < noon))}${trace(points.filter(([, y], i) => y > HORIZON && i > noon))}"/>
      <path class="sw-day__over" d="${trace(points.filter(([, y]) => y <= HORIZON))}"/></svg>`);
    const layer = (name: string, background: string): HTMLElement => {
      const element = h('i', { class: `sw-day__${name}` });
      element.style.background = background;
      return element;
    };
    this.carrier = h('i', { class: 'sw-day__carrier' }, h('i', { class: 'sw-day__glow' }), h('i', { class: 'sw-day__sun' }));
    this.element = h('span', { class: 'sw-day', 'aria-hidden': 'true' },
      h('span', { class: 'sw-day__picture' },
        layer('sky', gradient((sky) => sky.zenith)),
        layer('haze', gradient((sky) => sky.horizon)),
        layer('sea', `linear-gradient(rgb(255 255 255 / 0.2), transparent 45%, rgb(0 24 36 / 0.22)), ${gradient((sky) => mix(sky.sea, sky.horizon, 0.18))}`),
        drawing),
      this.carrier);
    this.element.style.setProperty('--sw-horizon', `${HORIZON}px`);
  }

  show(position: number): void {
    const hour = this.def.min + position * (this.def.max - this.def.min);
    this.carrier.style.transform = `translate(${(position * 100).toFixed(3)}%, ${heightAt(hour).toFixed(2)}px)`;
    this.element.classList.toggle('sw-day--night', sunAt(hour).elevation < -0.8);
    this.element.style.setProperty('--sw-sun', css(skyAt(hour).light));
  }
}

export class DaySlider extends Slider {
  private readonly phases: Record<ReturnType<typeof phaseAt>, string>;

  constructor(key: SettingKey, def: RangeDef, host: RowHost) {
    super(key, def, host, new DayTrack(def), 'sw-slider--day');
    this.phases = { night: host.text(STRINGS.night), dawn: host.text(STRINGS.dawn), day: host.text(STRINGS.day), dusk: host.text(STRINGS.dusk) };
    this.refresh();
  }

  // The base constructor refreshes once before the phases exist.
  protected override describe(value: number, text: string): string { return this.phases ? `${text}, ${this.phases[phaseAt(value)]}` : text; }
}
