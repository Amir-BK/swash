/**
 * Tileable close-up structure of granite, shared by all stones: a mosaic of crystals in three sizes with worn
 * borders. Channels: rg normal (x, y of a tangent plane, 0.5 = flat), b albedo factor (0.5 = 1), a height.
 */
import { mipChain } from './images.mjs';

/** Edge length of one tile in metres. */
export const DETAIL_TILE = 0.32;

const fract = (x) => x - Math.floor(x);
const hash = (x, y, s) => fract(Math.sin(x * 127.1 + y * 311.7 + s * 74.7) * 43758.5453);

/** Periodic gradient noise with `cells` lattice cells per tile, roughly -1..1. */
function gradientNoise(u, v, cells, seed) {
  const x = u * cells;
  const y = v * cells;
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const fx = x - xi;
  const fy = y - yi;
  const corner = (i, j) => {
    const a = hash((xi + i + cells) % cells, (yi + j + cells) % cells, seed) * Math.PI * 2;
    return Math.cos(a) * (fx - i) + Math.sin(a) * (fy - j);
  };
  const ease = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const tx = ease(fx);
  const ty = ease(fy);
  const a = corner(0, 0) * (1 - tx) + corner(1, 0) * tx;
  const b = corner(0, 1) * (1 - tx) + corner(1, 1) * tx;
  return (a * (1 - ty) + b * ty) * 1.5;
}

/** Closest crystal on a jittered periodic grid: id, offset to its centre and distance to the nearest border. */
function crystal(u, v, cells, seed) {
  const x = u * cells;
  const y = v * cells;
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  let d1 = 1e9;
  let d2 = 1e9;
  let best = null;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = (xi + i + cells) % cells;
      const cy = (yi + j + cells) % cells;
      const px = xi + i + 0.08 + 0.84 * hash(cx, cy, seed);
      const py = yi + j + 0.08 + 0.84 * hash(cx, cy, seed + 1);
      const d = Math.hypot(x - px, y - py);
      if (d < d1) {
        d2 = d1;
        d1 = d;
        best = { cx, cy, dx: x - px, dy: y - py };
      } else if (d < d2) d2 = d;
    }
  }
  return { ...best, border: d2 - d1 };
}

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function detailLevels(size = 1024) {
  const height = new Float32Array(size * size);
  const tone = new Float32Array(size * size);
  // Crystals per tile: about 6 mm, 3 mm and 1.4 mm.
  const layers = [
    { cells: 54, seed: 11, relief: 0.34, tilt: 0.3, groove: 0.3, tone: 0.13 },
    { cells: 108, seed: 23, relief: 0.2, tilt: 0.2, groove: 0.2, tone: 0.12 },
    { cells: 228, seed: 37, relief: 0.1, tilt: 0.1, groove: 0.09, tone: 0.08 },
  ];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const v = (y + 0.5) / size;
      let h = 0;
      let t = 0;
      for (const l of layers) {
        // Warped lookup: real crystal borders are not straight.
        const k = 0.55 / l.cells;
        const wu = fract(u + k * gradientNoise(u, v, l.cells, l.seed + 5) + 1);
        const wv = fract(v + k * gradientNoise(u, v, l.cells, l.seed + 6) + 1);
        const c = crystal(wu, wv, l.cells, l.seed);
        const r = (s) => hash(c.cx, c.cy, l.seed + s) * 2 - 1;
        const edge = smooth(0, 0.22, c.border);
        h += l.relief * r(2) * edge + l.tilt * (r(3) * c.dx + r(4) * c.dy) * edge - l.groove * (1 - edge);
        // Quartz is greyer, feldspar brighter; borders hold dirt.
        t += l.tone * (r(7) + 0.35 * r(2)) - 0.1 * (1 - edge);
      }
      h += 0.16 * gradientNoise(u, v, 14, 91) + 0.08 * gradientNoise(u, v, 320, 92);
      t += 0.05 * gradientNoise(u, v, 9, 93) + 0.06 * gradientNoise(u, v, 300, 94);
      height[y * size + x] = h;
      tone[y * size + x] = t;
    }
  }
  // Heights are in units of 0.5 mm.
  const texel = (DETAIL_TILE * 1000) / size;
  const top = new Float32Array(size * size * 4);
  let mean = 0;
  for (const t of tone) mean += t / tone.length;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const at = (i, j) => height[((y + j + size) % size) * size + ((x + i + size) % size)];
      const sx = ((at(1, 0) - at(-1, 0)) * 0.5) / (2 * texel);
      const sy = ((at(0, 1) - at(0, -1)) * 0.5) / (2 * texel);
      const l = Math.hypot(sx, sy, 1);
      const o = (y * size + x) * 4;
      top[o] = -sx / l;
      top[o + 1] = -sy / l;
      top[o + 2] = Math.exp(tone[y * size + x] - mean) * 0.5;
      top[o + 3] = 0.5 + at(0, 0) * 0.55;
    }
  }
  return mipChain({ data: top, size, channels: 4 }).map(({ data, size: n }) => {
    const out = new Float32Array(data.length);
    for (let i = 0; i < data.length; i += 4) {
      out[i] = 255 * (data[i] * 0.5 + 0.5);
      out[i + 1] = 255 * (data[i + 1] * 0.5 + 0.5);
      out[i + 2] = 255 * Math.min(1, data[i + 2]);
      out[i + 3] = 255 * Math.min(1, Math.max(0, data[i + 3]));
    }
    return { data: out, size: n };
  });
}
