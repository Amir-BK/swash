/** Float image helpers: hole filling, mip chains and the channel layouts the shader expects. */

/** @typedef {{ data: Float32Array, size: number, channels: number }} Image */

/** Reads a raw little endian u16 image, values 0..1. */
export function fromU16(buffer, size, channels) {
  const u = new Uint16Array(buffer.buffer, buffer.byteOffset, size * size * channels);
  const data = new Float32Array(u.length);
  for (let i = 0; i < u.length; i++) data[i] = u[i] / 65535;
  return { data, size, channels };
}

/** Grows a 0/1 mask by `radius` texels (square). */
export function growMask(mask, size, radius) {
  let cur = mask;
  for (let pass = 0; pass < 2; pass++) {
    const next = new Uint8Array(cur.length);
    const stride = pass ? size : 1;
    for (let line = 0; line < size; line++) {
      const base = pass ? line : line * size;
      let last = -1e9;
      for (let i = 0; i < size; i++) {
        if (cur[base + i * stride]) last = i;
        if (i - last <= radius) next[base + i * stride] = 1;
      }
      last = 1e9;
      for (let i = size - 1; i >= 0; i--) {
        if (cur[base + i * stride]) last = i;
        if (last - i <= radius) next[base + i * stride] = 1;
      }
    }
    cur = next;
  }
  return cur;
}

/** Push-pull: texels outside the mask take the average of what lies nearby. Keeps mips free of background colour. */
export function fillHoles(img, mask) {
  const { data, size, channels: ch } = img;
  const levels = [{ data, weight: Float32Array.from(mask), size }];
  while (levels[levels.length - 1].size > 1) {
    const up = levels[levels.length - 1];
    const n = up.size >> 1;
    const d = new Float32Array(n * n * ch);
    const w = new Float32Array(n * n);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const o = y * n + x;
        let sum = 0;
        for (let k = 0; k < 4; k++) {
          const i = (y * 2 + (k >> 1)) * up.size + x * 2 + (k & 1);
          const wi = up.weight[i];
          if (wi <= 0) continue;
          sum += wi;
          for (let c = 0; c < ch; c++) d[o * ch + c] += up.data[i * ch + c] * wi;
        }
        if (sum > 0) for (let c = 0; c < ch; c++) d[o * ch + c] /= sum;
        w[o] = Math.min(sum, 1);
      }
    }
    levels.push({ data: d, weight: w, size: n });
  }
  for (let l = levels.length - 2; l >= 0; l--) {
    const { data: d, weight: w, size: n } = levels[l];
    const low = levels[l + 1];
    const m = low.size;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const o = y * n + x;
        if (w[o] >= 1) continue;
        // Bilinear from the coarser level.
        const fx = Math.min(Math.max((x + 0.5) / 2 - 0.5, 0), m - 1);
        const fy = Math.min(Math.max((y + 0.5) / 2 - 0.5, 0), m - 1);
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        const x1 = Math.min(x0 + 1, m - 1);
        const y1 = Math.min(y0 + 1, m - 1);
        const tx = fx - x0;
        const ty = fy - y0;
        for (let c = 0; c < ch; c++) {
          const v = (low.data[(y0 * m + x0) * ch + c] * (1 - tx) + low.data[(y0 * m + x1) * ch + c] * tx) * (1 - ty)
            + (low.data[(y1 * m + x0) * ch + c] * (1 - tx) + low.data[(y1 * m + x1) * ch + c] * tx) * ty;
          d[o * ch + c] = d[o * ch + c] * w[o] + v * (1 - w[o]);
        }
      }
    }
  }
  return img;
}

/** Box filtered half size copy. */
export function halve({ data, size, channels: ch }) {
  const n = Math.max(1, size >> 1);
  const out = new Float32Array(n * n * ch);
  for (let y = 0; y < n; y++) {
    const y0 = Math.min(y * 2, size - 1) * size;
    const y1 = Math.min(y * 2 + 1, size - 1) * size;
    for (let x = 0; x < n; x++) {
      const x0 = Math.min(x * 2, size - 1);
      const x1 = Math.min(x * 2 + 1, size - 1);
      for (let c = 0; c < ch; c++) {
        out[(y * n + x) * ch + c] = (data[(y0 + x0) * ch + c] + data[(y0 + x1) * ch + c] + data[(y1 + x0) * ch + c] + data[(y1 + x1) * ch + c]) / 4;
      }
    }
  }
  return { data: out, size: n, channels: ch };
}

/** Full chain down to 1 x 1, box filtered in the given (linear) space. */
export function mipChain(img) {
  const chain = [img];
  while (chain[chain.length - 1].size > 1) chain.push(halve(chain[chain.length - 1]));
  return chain;
}

export const toSrgb = (x) => (x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055);

/** Value at which `share` of the masked texels lie above. */
function quantileAbove(data, channels, channel, mask, share) {
  const bins = new Uint32Array(65536);
  let n = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    bins[Math.min(65535, Math.floor(data[i * channels + channel] * 65535))]++;
    n++;
  }
  let left = share * n;
  for (let b = 65535; b >= 0; b--) {
    left -= bins[b];
    if (left <= 0) return b / 65535;
  }
  return 0;
}

/**
 * Fleck channel of the albedo map. 0.5 is plain rock, dark minerals live above 0.75, pale ones below 0.25 and the
 * outlines are the level sets at exactly 0.75 and 0.25. FLECK_SOFT is the width of the ramp the shader uses when one
 * texel covers one pixel; the mips store values that give the right average coverage under that same ramp.
 */
export const FLECK_SOFT = 0.3;
const RANGE = 0.13;

/** @param {Image} albedo rgb linear, a: raw fleck field. Returns the RGBA levels, 0..255, colour in sRGB. */
export function albedoLevels(albedo, mask, flecks) {
  const { data, size } = albedo;
  const n = size * size;
  const dark = flecks?.coverage ?? 0;
  const pale = flecks?.pale ?? 0;
  const tDark = dark > 0 ? quantileAbove(data, 4, 3, mask, dark) : 2;
  const tPale = pale > 0 ? quantileAbove(data, 4, 3, mask, 1 - pale) : -1;
  const ramp = (v, at) => Math.min(Math.max((v - at) / FLECK_SOFT + 0.5, 0), 1);
  // Coverage of dark and pale flecks goes down the chain next to the colour.
  const work = new Float32Array(n * 6);
  const top = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const f = data[i * 4 + 3];
    const up = dark > 0 ? Math.min(Math.max(0.25 + ((f - tDark) / RANGE) * 0.25, 0), 0.5) : 0;
    const down = pale > 0 ? Math.min(Math.max(0.25 + ((tPale - f) / RANGE) * 0.25, 0), 0.5) : 0;
    const v = 0.5 + (up >= down ? up : -down);
    top[i] = v;
    for (let c = 0; c < 3; c++) work[i * 6 + c] = data[i * 4 + c];
    work[i * 6 + 3] = ramp(v, 0.75);
    work[i * 6 + 4] = ramp(1 - v, 0.75);
    work[i * 6 + 5] = v;
  }
  const only = dark > 0 && !(pale > 0) ? 1 : pale > 0 && !(dark > 0) ? -1 : 0;
  return mipChain({ data: work, size, channels: 6 }).map((img, level) => {
    const out = new Float32Array(img.size * img.size * 4);
    for (let i = 0; i < img.size * img.size; i++) {
      for (let c = 0; c < 3; c++) out[i * 4 + c] = 255 * Math.min(1, toSrgb(img.data[i * 6 + c]));
      let v;
      if (level === 0) v = top[i];
      else if (dark <= 0 && pale <= 0) v = 0.5;
      else {
        const cd = img.data[i * 6 + 3];
        const cp = img.data[i * 6 + 4];
        const side = only || (cd === cp ? Math.sign(img.data[i * 6 + 5] - 0.5) : Math.sign(cd - cp));
        v = side >= 0 ? 0.75 + FLECK_SOFT * (cd - 0.5) : 0.25 - FLECK_SOFT * (cp - 0.5);
      }
      out[i * 4 + 3] = 255 * v;
    }
    return { data: out, size: img.size };
  });
}

const unpackNormals = ({ data, size }) => {
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i += 3) {
    const x = data[i] * 2 - 1;
    const y = data[i + 1] * 2 - 1;
    const z = data[i + 2] * 2 - 1;
    const l = Math.hypot(x, y, z) || 1;
    out[i] = x / l;
    out[i + 1] = y / l;
    out[i + 2] = z / l;
  }
  return { data: out, size, channels: 3 };
};

/** Unit object space normals on every level. */
export function normalLevels(normal) {
  return mipChain(unpackNormals(normal)).map(({ data, size }) => {
    const out = new Float32Array(size * size * 4).fill(255);
    for (let i = 0; i < size * size; i++) {
      const l = Math.hypot(data[i * 3], data[i * 3 + 1], data[i * 3 + 2]) || 1;
      for (let c = 0; c < 3; c++) out[i * 4 + c] = 255 * ((data[i * 3 + c] / l) * 0.5 + 0.5);
    }
    return { data: out, size };
  });
}

/**
 * Occlusion, roughness, height, crust. Roughness grows on the mips by the normal variance that the normal map loses
 * there, which keeps distant wet stones from sparkling.
 */
export function surfaceLevels(surface, normal, targetSize) {
  let img = surface;
  while (img.size > targetSize) img = halve(img);
  const lengths = new Map(mipChain(unpackNormals(normal)).map(({ data, size }) => [size, data]));
  return mipChain(img).map(({ data, size }) => {
    const n = lengths.get(size);
    const out = new Float32Array(size * size * 4);
    for (let i = 0; i < size * size; i++) {
      const spread = 1 - Math.min(1, Math.hypot(n[i * 3], n[i * 3 + 1], n[i * 3 + 2]));
      const r = data[i * 4 + 1];
      const alpha2 = Math.min(1, r ** 4 + Math.min(2 * spread, 0.25));
      out[i * 4] = 255 * data[i * 4];
      out[i * 4 + 1] = 255 * alpha2 ** 0.25;
      out[i * 4 + 2] = 255 * data[i * 4 + 2];
      out[i * 4 + 3] = 255 * data[i * 4 + 3];
    }
    return { data: out, size };
  });
}
