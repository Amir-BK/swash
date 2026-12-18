/**
 * Colours of the day for the time control, the mood beads and the light on the
 * glass edge. Sun and moon follow the same path as in the scene.
 */
import { moonAt, sunAt } from '../app/sun.ts';
import { clamp, lerp, smoothstep } from './dom.ts';

export type Rgb = [number, number, number];

export interface Sky { zenith: Rgb; horizon: Rgb; sea: Rgb; light: Rgb }

const hex = (value: string): Rgb => [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16)) as Rgb;

/** Elevation of the sun in degrees, then zenith, horizon, sea and the colour of the light. */
const PALETTE = ([
  [-54, '#0a1330', '#17264a', '#070d1e', '#c6d6f4'],
  [-18, '#0c1838', '#1c2c52', '#09122a', '#c6d6f4'],
  [-11, '#122450', '#364170', '#101d3c', '#bccaf0'],
  [-6, '#223769', '#86608a', '#1c2d4e', '#dcb6c6'],
  [-2, '#3a5a92', '#e0836a', '#304a66', '#ffb58a'],
  [2, '#5a86b4', '#f8ae68', '#4c7282', '#ffcb94'],
  [8, '#6a9fc4', '#fac988', '#458695', '#ffd9a6'],
  [17, '#68a3cc', '#f3d9a6', '#358b99', '#ffe6bd'],
  [38, '#418fd2', '#cfe6ee', '#2290a0', '#fff9ee'],
  [70, '#3683cf', '#c2e3f2', '#1c95a4', '#ffffff'],
] as [number, string, string, string, string][]).map(([elevation, ...colours]) => ({ elevation, colours: colours.map(hex) }));

const DAWN = hex('#f0a9ae');
const MIST = hex('#dfe6e6');

export const mix = (a: Rgb, b: Rgb, t: number): Rgb => [0, 1, 2].map((i) => lerp(a[i], b[i], t)) as Rgb;
export const css = (c: Rgb, alpha = 1): string => {
  const [r, g, b] = c.map((v) => Math.round(clamp(v, 0, 255)));
  return alpha >= 1 ? `rgb(${r} ${g} ${b})` : `rgb(${r} ${g} ${b} / ${+alpha.toFixed(3)})`;
};

export const skyAt = (hour: number, haze = 0.3): Sky => skyFor(sunAt(hour).elevation, hour < 12, haze);

export function skyFor(elevation: number, morning: boolean, haze = 0.3): Sky {
  let i = 1;
  while (i < PALETTE.length - 1 && PALETTE[i].elevation < elevation) i++;
  const a = PALETTE[i - 1], b = PALETTE[i];
  const t = clamp((elevation - a.elevation) / (b.elevation - a.elevation), 0, 1);
  let [zenith, horizon, sea, light] = a.colours.map((c, k) => mix(c, b.colours[k], t));
  // Mornings are cleaner and pinker than evenings.
  if (morning) horizon = mix(horizon, DAWN, 0.5 * smoothstep(-9, -2, elevation) * (1 - smoothstep(4, 14, elevation)));
  const milk = clamp(haze - 0.25, 0, 1) * smoothstep(-4, 10, elevation);
  horizon = mix(horizon, MIST, milk * 0.6);
  zenith = mix(zenith, MIST, milk * 0.45);
  sea = mix(sea, MIST, milk * 0.3);
  return { zenith, horizon, sea, light };
}

/**
 * Brightness of the picture guessed from the time of day, for as long as nobody measures it: 0.49 by day
 * and 0.15 at night (see theme.ts), the change while the sun is between -6° and 8°.
 */
export const luminanceAt = (hour: number): number => lerp(0.15, 0.49, smoothstep(-6, 8, sunAt(hour).elevation));

export type Phase = 'night' | 'dawn' | 'day' | 'dusk';

export function phaseAt(hour: number): Phase {
  const { elevation } = sunAt(hour);
  if (elevation > 0) return 'day';
  if (elevation < -12) return 'night';
  return hour < 12 ? 'dawn' : 'dusk';
}

/** Direction towards the light on the screen (x right, y up) for somebody who looks out to the sea, and its colour. */
export function lightAt(hour: number): { x: number; y: number; colour: Rgb } {
  const sun = sunAt(hour);
  const body = sun.elevation > -6 ? sun : moonAt(hour);
  const rad = Math.PI / 180;
  // The default view looks towards -Z, which is azimuth 270.
  const side = (body.azimuth - 270) * rad;
  const up = Math.max(0.12, Math.sin(body.elevation * rad));
  return { x: Math.sin(side) * Math.cos(body.elevation * rad), y: up, colour: skyAt(hour).light };
}
