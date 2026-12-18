/**
 * Optical properties of the water, per metre for red, green and blue, shared by the views from
 * below and above.
 *
 * The presets are fitted to the look targets under water (docs/notes/look-targets.md, section 8) with
 * the formulas of optics.wgsl: red is gone after a few metres, so nearby sand turns olive, ten
 * metres turn it teal, and the distance ends in the blue that is scattered far more than it is
 * absorbed. Seen from above, the shallows turn green within 40 cm (section 7), much
 * faster than any absorption that also fits the view from below allows; a view from above may
 * add its own tint for the first decimetres.
 */
export type Rgb = [number, number, number];
export type WaterTint = 'lagoon' | 'atlantic' | 'emerald';

export interface WaterOptics {
  /** Per metre. */
  absorption: Rgb;
  /** Per metre. */
  scattering: Rgb;
}

interface Preset { absorption: Rgb; scattering: Rgb }

/** At a clarity of 0.7. */
const PRESETS: Record<WaterTint, Preset> = {
  // Fitted: bed colours at 2, 4, 8 and 18 m and the open water within 7 % (rms of the logarithm).
  lagoon: { absorption: [0.204, 0.032, 0.054], scattering: [0.0056, 0.0155, 0.115] },
  // Colder and less clear: more particles, open water blue-grey.
  atlantic: { absorption: [0.228, 0.042, 0.075], scattering: [0.010, 0.026, 0.115] },
  // Yellow matter takes the blue: open water green.
  emerald: { absorption: [0.215, 0.030, 0.085], scattering: [0.010, 0.028, 0.085] },
};

/** Suspended sand and silt: scatters nearly grey, absorbs mostly blue. Per metre at clarity 0. */
const SILT_SCATTER: Rgb = [0.57, 0.60, 0.63];
const SILT_ABSORB: Rgb = [0.05, 0.07, 0.12];

/**
 * clarity: 0 = murky, 0.7 = the default, 1 = very clear.
 * Distance at which a dark object fades (see visibility()), lagoon: 5.5 m, 14 m, 82 m, 100 m at 0, 0.35, 0.7, 1.
 */
export function waterOptics(tint: WaterTint = 'lagoon', clarity = 0.7): WaterOptics {
  const p = PRESETS[tint] ?? PRESETS.lagoon;
  const c = Math.min(1, Math.max(0, clarity));
  // Clearer than the default: fewer fine particles. Murkier: sediment, which is grey, not blue.
  const fine = 1 - 0.55 * (Math.max(0, c - 0.7) / 0.3);
  const silt = (Math.max(0, 0.7 - c) / 0.7) ** 1.5;
  return {
    absorption: p.absorption.map((a, i) => a + SILT_ABSORB[i] * silt) as Rgb,
    scattering: p.scattering.map((b, i) => b * fine + SILT_SCATTER[i] * silt) as Rgb,
  };
}

/** Distance in metres at which a dark object fades into the water (2 % contrast, green). */
export function visibility(o: WaterOptics): number {
  return Math.log(50) / (o.absorption[1] + o.scattering[1]);
}
