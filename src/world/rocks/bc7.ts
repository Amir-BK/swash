/**
 * Software decoder for the BC7 blocks of our own textures, for graphics chips without texture-compression-bc
 * (phones). Covers the modes that tools/assets/lib/bc7.mjs writes: 1, 5 and 6.
 */

const WEIGHTS = {
  2: [0, 21, 43, 64],
  3: [0, 9, 18, 27, 37, 46, 55, 64],
  4: [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64],
} as const;

/** Two subset partitions, bit i set: pixel i belongs to subset 1. */
const PARTITIONS = [
  0xcccc, 0x8888, 0xeeee, 0xecc8, 0xc880, 0xfeec, 0xfec8, 0xec80, 0xc800, 0xffec, 0xfe80, 0xe800, 0xffe8, 0xff00, 0xfff0, 0xf000,
  0xf710, 0x008e, 0x7100, 0x08ce, 0x008c, 0x7310, 0x3100, 0x8cce, 0x088c, 0x3110, 0x6666, 0x366c, 0x17e8, 0x0ff0, 0x718e, 0x399c,
  0xaaaa, 0xf0f0, 0x5a5a, 0x33cc, 0x3c3c, 0x55aa, 0x9696, 0xa55a, 0x73ce, 0x13c8, 0x324c, 0x3bdc, 0x6996, 0xc33c, 0x9966, 0x0660,
  0x0272, 0x04e4, 0x4e40, 0x2720, 0xc936, 0x936c, 0x39c6, 0x639c, 0x9336, 0x9cc6, 0x817e, 0xe718, 0xccf0, 0x0fcc, 0x7744, 0xee22,
];
/** Pixel of subset 1 whose top index bit is implied to be zero. */
const ANCHORS = [
  15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 2, 8, 2, 2, 8, 8, 15, 2, 8, 2, 2, 8, 8, 2, 2,
  15, 15, 6, 8, 2, 8, 15, 15, 2, 8, 2, 2, 2, 15, 15, 6, 6, 2, 6, 8, 15, 15, 2, 2, 15, 15, 15, 15, 15, 2, 2, 15,
];

const mix = (a: number, b: number, w: number): number => ((64 - w) * a + w * b + 32) >> 6;

/** Whole mip level, RGBA 8 bit. Edges are assumed to be at least 4 texels or padded like the GPU does it. */
export function decodeBc7(blocks: Uint8Array, width: number, height: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(width * height * 4);
  const words = new Uint32Array(4);
  const e = new Uint8Array(12);
  const colour = new Uint8Array(16);
  const px = new Uint8Array(64);
  const perRow = Math.max(1, Math.ceil(width / 4));
  let pos = 0;
  const get = (bits: number): number => {
    const w = pos >> 5, s = pos & 31;
    let v = words[w] >>> s;
    if (s + bits > 32) v |= words[w + 1] << (32 - s);
    pos += bits;
    return v & ((1 << bits) - 1);
  };
  for (let b = 0; b * 16 < blocks.length; b++) {
    const at = b * 16;
    for (let i = 0; i < 4; i++) words[i] = blocks[at + i * 4] | (blocks[at + i * 4 + 1] << 8) | (blocks[at + i * 4 + 2] << 16) | (blocks[at + i * 4 + 3] << 24);
    pos = 0;
    let mode = 0;
    while (mode < 8 && !get(1)) mode++;
    if (mode === 6) {
      for (let i = 0; i < 8; i++) e[i] = get(7);
      const p0 = get(1), p1 = get(1);
      for (let i = 0; i < 8; i++) e[i] = (e[i] << 1) | (i & 1 ? p1 : p0);
      for (let i = 0; i < 16; i++) {
        const w = WEIGHTS[4][get(i ? 4 : 3)];
        for (let c = 0; c < 4; c++) px[i * 4 + c] = mix(e[c * 2], e[c * 2 + 1], w);
      }
    } else if (mode === 5) {
      const turn = get(2);
      for (let i = 0; i < 6; i++) { const q = get(7); e[i] = (q << 1) | (q >> 6); }
      const a0 = get(8), a1 = get(8);
      for (let i = 0; i < 16; i++) colour[i] = get(i ? 2 : 1);
      for (let i = 0; i < 16; i++) {
        const w = WEIGHTS[2][colour[i]], o = i * 4;
        for (let c = 0; c < 3; c++) px[o + c] = mix(e[c * 2], e[c * 2 + 1], w);
        px[o + 3] = mix(a0, a1, WEIGHTS[2][get(i ? 2 : 1)]);
        if (turn) { const t = px[o + 3]; px[o + 3] = px[o + turn - 1]; px[o + turn - 1] = t; }
      }
    } else if (mode === 1) {
      const part = get(6), bits = PARTITIONS[part];
      for (let i = 0; i < 12; i++) e[i] = get(6);
      const p0 = get(1), p1 = get(1);
      for (let i = 0; i < 12; i++) { const v = (e[i] << 1) | ((i >> 1) & 1 ? p1 : p0); e[i] = (v << 1) | (v >> 6); }
      for (let i = 0; i < 16; i++) {
        const s = (bits >> i) & 1;
        const w = WEIGHTS[3][get(i === 0 || (s && i === ANCHORS[part]) ? 2 : 3)];
        for (let c = 0; c < 3; c++) px[i * 4 + c] = mix(e[c * 4 + s * 2], e[c * 4 + s * 2 + 1], w);
        px[i * 4 + 3] = 255;
      }
    } else throw new Error(`BC7 mode ${mode} is not used by our textures`);

    const x0 = (b % perRow) * 4, y0 = Math.floor(b / perRow) * 4;
    const columns = Math.min(4, width - x0), rows = Math.min(4, height - y0);
    for (let y = 0; y < rows; y++) out.set(px.subarray(y * 16, y * 16 + columns * 4), ((y0 + y) * width + x0) * 4);
  }
  return out;
}
