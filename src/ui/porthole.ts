/** A mood as a small round window onto the sea, drawn from the values of the preset. */
import type { Values } from '../app/settings.ts';
import { moonAt, sunAt } from '../app/sun.ts';
import { css, mix, skyAt } from './daylight.ts';
import { clamp, fromMarkup, lerp, smoothstep, uniqueId } from './dom.ts';

const HORIZON = 23;

export function porthole(values: Partial<Values>, defaults: Values): SVGSVGElement {
  const v = { ...defaults, ...values };
  const id = uniqueId('window');
  const sky = skyAt(v.time, v.haze);
  const sun = sunAt(v.time);
  const day = sun.elevation > -4;
  const body = day ? sun : moonAt(v.time);
  // The view looks out to the sea at azimuth 270; whatever stands behind the viewer is folded to the side.
  const side = Math.sin(((body.azimuth - 270) * Math.PI) / 180);
  const x = 20 + clamp(side * 1.25, -1, 1) * 9 * (1 - smoothstep(35, 70, body.elevation));
  const y = HORIZON - 1 - clamp(body.elevation / 70, 0, 1) ** 0.72 * 17;
  const r = day ? lerp(3.4, 2.5, smoothstep(0, 40, sun.elevation)) : 2.8;
  const dull = clamp(v.clouds * 0.9, 0, 0.5);
  const grey = mix(sky.horizon, [196, 206, 210], 0.6);
  const zenith = mix(sky.zenith, grey, dull), horizon = mix(sky.horizon, grey, dull);
  const foam = smoothstep(0.5, 0.9, v.swellHeight);
  /** A smooth line of water across the window. */
  const crest = (y0: number, a: number, length: number, shift: number): string => {
    let d = '';
    for (let i = 0; i <= 40; i++) d += `${i ? 'L' : 'M'}${i} ${(y0 - a * (Math.abs(Math.sin((i / length + shift) * Math.PI)) ** 1.5 - 0.5)).toFixed(2)}`;
    return d;
  };
  const glitter = css(sky.light);
  const streaks = [[26.2, 3], [29, 5], [32.2, 3.6], [35.6, 6]]
    .map(([sy, w], i) => `<path d="M${(x - w / 2 + (i % 2 ? 0.8 : -0.6)).toFixed(1)} ${sy}h${w}" stroke="#fff" stroke-opacity="${((day ? 0.62 : 0.42) - i * 0.1).toFixed(2)}" stroke-width="1.1"/>`).join('');
  return fromMarkup(`<svg class="sw-mood__picture" viewBox="0 0 40 40" aria-hidden="true">
    <defs>
      <linearGradient id="${id}s" x2="0" y2="1"><stop stop-color="${css(zenith)}"/><stop offset="1" stop-color="${css(horizon)}"/></linearGradient>
      <linearGradient id="${id}w" x2="0" y2="1"><stop stop-color="${css(mix(sky.sea, horizon, 0.35))}"/><stop offset="1" stop-color="${css(sky.sea)}"/></linearGradient>
      <radialGradient id="${id}g"><stop stop-color="${glitter}" stop-opacity=".75"/><stop offset="1" stop-color="${glitter}" stop-opacity="0"/></radialGradient>
      <clipPath id="${id}c"><circle cx="20" cy="20" r="20"/></clipPath>
    </defs>
    <g clip-path="url(#${id}c)" fill="none" stroke-linecap="round">
      <path d="M0 0h40v${HORIZON + 1}H0z" fill="url(#${id}s)"/>
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${day ? 13 : 8}" fill="url(#${id}g)"/>
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(1)}" fill="${day ? css(mix(sky.light, [255, 255, 255], 0.65)) : '#eef3fd'}"/>
      <path d="${foam > 0 ? crest(HORIZON, 0.9, 11, 0.2) : `M0 ${HORIZON}H40`}V40H0z" fill="url(#${id}w)"/>
      <ellipse cx="${x.toFixed(1)}" cy="31" rx="${day ? 8 : 6}" ry="10" fill="url(#${id}g)" opacity="${foam > 0.2 ? 0.25 : 0.8}"/>
      ${foam < 0.2 ? streaks : ''}
      ${foam > 0 ? [[26.6, 1.6, 10, 0.1], [31, 2.6, 14, 0.55], [36.6, 3.4, 19, 0.2]].map(([cy, a, length, shift], i) => `<path d="${crest(cy, a, length, shift)}" stroke="#fff" stroke-opacity="${(foam * (0.6 + i * 0.15)).toFixed(2)}" stroke-width="${1 + i * 0.6}"/>`).join('') : ''}
    </g></svg>`);
}
