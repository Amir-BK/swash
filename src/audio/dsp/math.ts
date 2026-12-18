/** Samples rendered per pass. Matches the render quantum of Web Audio. */
export const BLOCK = 128;

export const TAU = Math.PI * 2;
/** Scales a signed 32 bit integer to -1..1. */
export const INT_TO_UNIT = 1 / 2147483648;

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
export const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
export const smoothstep = (a: number, b: number, v: number): number => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
export const dbToGain = (db: number): number => Math.exp(db * 0.11512925464970229);

/** Per-step coefficient of a one-pole follower with time constant `tau` seconds. */
export const followCoef = (tau: number, rate: number): number => 1 - Math.exp(-1 / (tau * rate));
/** Per-sample coefficient of a one-pole lowpass at `hz`. */
export const lowpassCoef = (hz: number, rate: number): number => 1 - Math.exp((-TAU * hz) / rate);

/** Filter states below this are silence. Flushing them keeps denormals out of every feedback path. */
export const flush = (v: number): number => (v < 1e-20 && v > -1e-20 ? 0 : v);

/**
 * White noise spreads its power up to half the sample rate, so a fixed band gets
 * less of it at higher rates. All levels are tuned at 48 kHz, this evens them out.
 */
export const noiseGain = (sampleRate: number): number => Math.sqrt(sampleRate / 48000);
