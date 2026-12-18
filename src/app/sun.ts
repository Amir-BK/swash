/**
 * Where sun and moon stand at a given hour. The beach looks out to the sea
 * towards -Z; west lies ahead and to the left, so the sun sets over the water.
 *
 * A place may lie elsewhere on the globe (Scene.sky): the lagoon lies in the tropics, where the sun rises
 * high at noon and drops steeply in the evening, and its clock runs a little ahead of the sun, as at the
 * eastern edge of a time zone. The place is set once per page, before anything asks (main.ts), since the
 * scene is chosen once per page.
 */
const RAD = Math.PI / 180;
const DECLINATION = 8 * RAD;

/** Where on the globe a place lies, as far as the sun cares. */
export interface Place {
  /** Degrees north. */
  latitude: number;
  /** Clock hour at which the sun stands highest. */
  noon: number;
  /** Angle of geographic south in the xz plane (0 = +X, 90 = +Z), degrees. */
  south: number;
}

/** The beach. */
const DEFAULT: Place = { latitude: 28, noon: 12, south: 138 };
let place: Place = DEFAULT;

/** Sets the place of this page; leave out to go back to the beach's. */
export function usePlace(p: Partial<Place> = {}): void { place = { ...DEFAULT, ...p }; }

export interface SkyPosition { /** Degrees above the horizon. */ elevation: number; /** Degrees in the xz plane, 0 = +X, 90 = +Z. */ azimuth: number }

function position(hourAngle: number, declination: number): SkyPosition {
  const h = hourAngle * RAD;
  const lat = place.latitude * RAD;
  const s = Math.sin(lat) * Math.sin(declination) + Math.cos(lat) * Math.cos(declination) * Math.cos(h);
  const fromSouth = Math.atan2(Math.sin(h), Math.cos(h) * Math.sin(lat) - Math.tan(declination) * Math.cos(lat));
  return { elevation: Math.asin(s) / RAD, azimuth: (place.south + fromSouth / RAD + 360) % 360 };
}

export function sunAt(hour: number): SkyPosition { return position((hour - place.noon) * 15, DECLINATION); }

/** The moon runs a few hours behind the sun and stands over the sea late in the evening. */
export function moonAt(hour: number): SkyPosition { return position((hour - place.noon - 6.2) * 14.5, 6 * RAD); }
