/**
 * Builds the plants of the lagoon: trees, shrubs and creepers grown with TreeGen Studio (a procedural plant
 * generator by SamG-Coder and contributors, MIT, https://github.com/samg-coder/ProcThreeTree), a fern scanned by
 * Poly Haven (CC0).
 *
 *   node tools/assets/flora.mjs --treegen <TreeGen Studio checkout> [--only palm_a,fern]
 *
 * The TreeGen checkout can also be given as the environment variable TREEGEN.
 *
 * TreeGen is only read: its src is copied into .cache, where `three` resolves to the project's copy, and its
 * generator runs in Node (geometry and maps are plain arrays). Every plant gets four levels of detail from
 * TreeGen's own reducer (createMeshLOD: thins the canopy and enlarges the cards that stay, keeps the wind data);
 * the far bark is simplified further with meshoptimizer. Out:
 *
 *   public/assets/flora/flora.bin.zst   vertices (6 words each, see FLORA_VERTEX in src/world/flora/flora.wgsl)
 *                                       and 32 bit indices of all plants, zstd
 *   public/assets/flora/leaves.ktx2     leaf maps, one array layer per plant: linear-filtered BC7 sRGB, mips keep
 *                                       the share of covered texels, so far crowns do not thin out
 *   public/assets/flora/bark.ktx2       bark albedo per plant, BC7 sRGB
 *   public/assets/flora/bark-normal.ktx2  bark normals per plant, BC7
 *   src/world/flora/manifest.json       plants, their bounds and the index ranges of every level and part
 */
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { constants as z, zstdCompressSync } from 'node:zlib';
import { constants, setPriority } from 'node:os';
import { MeshoptSimplifier } from 'meshoptimizer';
import sharp from 'sharp';
import { KHR_SUPERCOMPRESSION_ZSTD, VK_FORMAT_BC7_SRGB_BLOCK, VK_FORMAT_BC7_UNORM_BLOCK, write } from 'ktx-parse';
import { Bc7Encoder } from './lib/bc7.mjs';
import { fillHoles } from './lib/images.mjs';
import { fetchModel, fetchTexture } from './lib/polyhaven.mjs';

await MeshoptSimplifier.ready;
try { setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here */ }

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../..');
const CACHE = join(HERE, '.cache');
const OUT = join(ROOT, 'public/assets/flora');
const MANIFEST = join(ROOT, 'src/world/flora/manifest.json');
const argv = process.argv.slice(2);
const value = (name, fallback) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : fallback);
const TREEGEN = value('treegen', process.env.TREEGEN);

/** Side of every layer of the leaf maps, and of the bark maps. */
const MAP = 512;
const BARK = 256;

/**
 * The plants. `lods`: TreeGen detail factors from near to far (1 = the full plant). `bark`: most triangles of the
 * bark per level, the rest is simplified away. `roughness`, `transmit`: leaf look, see flora.wgsl. `tone`: rgb
 * factor on the leaf tint (the palms' fronds came out pale lime from above, beside the darker wood).
 * A lagoon of a coral island: coconut palms along every shore, tamanu (Beach Calophyllum) as the big shade
 * trees behind, sea hibiscus and sea grape at the edge of the wood, screw pines on the sand, beach morning
 * glory creeping out over the dunes, ferns in the shade near the visitor.
 */
const PLANTS = [
  { id: 'palm_a', species: 'Coconut Palm', seed: 7, lods: [0.3, 0.06, 0.015, 0.004], bark: [Infinity, 3000, 900, 260], swing: 1.5, roughness: 0.55, transmit: 0.4, tone: [0.76, 0.84, 0.8] },
  { id: 'palm_b', species: 'Coconut Palm', seed: 23, lods: [0.3, 0.06, 0.015, 0.004], bark: [Infinity, 3000, 900, 260], swing: 1.5, roughness: 0.55, transmit: 0.4, tone: [0.76, 0.84, 0.8] },
  { id: 'tamanu', species: 'Beach Calophyllum', seed: 5, lods: [0.06, 0.02, 0.006, 0.0015], bark: [8000, 3000, 1100, 300], swing: 0.6, roughness: 0.45, transmit: 0.35 },
  { id: 'hibiscus', species: 'Sea Hibiscus', seed: 3, lods: [0.07, 0.025, 0.006, 0.0015], bark: [7000, 3000, 1000, 280], swing: 0.7, roughness: 0.55, transmit: 0.5 },
  { id: 'seagrape', species: 'Sea Grape', seed: 9, lods: [0.1, 0.03, 0.008, 0.002], bark: [6000, 2500, 800, 220], swing: 0.6, roughness: 0.4, transmit: 0.35 },
  { id: 'pandanus', species: 'Screw Pine', seed: 4, lods: [0.4, 0.12, 0.03, 0.01], bark: [Infinity, 2000, 600, 200], swing: 0.8, roughness: 0.45, transmit: 0.45 },
  { id: 'creeper', species: 'Beach Morning Glory', seed: 2, lods: [0.5, 0.15, 0.04, 0.04], bark: [Infinity, 1000, 300, 100], swing: 0.15, roughness: 0.5, transmit: 0.5 },
  { id: 'fern', polyhaven: 'fern_02', lods: [1, 0.45, 0.18, 0.06], swing: 0.5, roughness: 0.55, transmit: 0.6 },
];

const only = value('only', '').split(',').filter(Boolean);

// ------------------------------------------------------------------------------------------------ TreeGen

async function treegen() {
  if (!TREEGEN || !existsSync(join(TREEGEN, 'src/index.js'))) {
    throw new Error('TreeGen Studio not found: pass --treegen <checkout of https://github.com/samg-coder/ProcThreeTree> or set TREEGEN');
  }
  const dir = join(CACHE, 'treegen');
  // A fresh copy each run: TreeGen may have changed since.
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await cp(join(TREEGEN, 'src'), join(dir, 'src'), { recursive: true });
  if (existsSync(join(TREEGEN, 'docs/phenology'))) await cp(join(TREEGEN, 'docs/phenology'), join(dir, 'docs/phenology'), { recursive: true });
  const pkg = JSON.parse(await readFile(join(TREEGEN, 'package.json'), 'utf8'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'treegen-copy', type: 'module', private: true }));
  return { lib: await import(pathToFileURL(join(dir, 'src/index.js')).href), version: pkg.version };
}

/** Plain arrays of a three.js geometry: position, normal, uv, colour (rgb), wind (rgba 0..1), index. */
function arrays(g) {
  const a = g.attributes;
  const n = a.position.count;
  const get = (attr, size) => {
    const out = new Float32Array(n * size);
    if (!attr) return out;
    for (let i = 0; i < n; i++) for (let k = 0; k < size; k++) out[i * size + k] = k < attr.itemSize ? attr.getComponent(i, k) : 0;
    return out;
  };
  const index = g.index ? Uint32Array.from(g.index.array) : Uint32Array.from({ length: n }, (_, i) => i);
  const colour = a.color ? get(a.color, 3) : new Float32Array(n * 3).fill(1);
  return { position: get(a.position, 3), normal: get(a.normal, 3), uv: get(a.uv, 2), colour, wind: get(a.wind, 4), index };
}

/** RGBA 0..1 floats of a three.js DataTexture, top row first. */
function pixels(t) {
  const { data, width, height } = t.image;
  const out = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    // DataTextures start at the bottom row.
    const src = (height - 1 - y) * width * 4;
    for (let i = 0; i < width * 4; i++) out[y * width * 4 + i] = data[src + i] / 255;
  }
  return { data: out, width, height };
}

async function growTreegen(lib, plant) {
  const tree = lib.createTree({ species: plant.species, seed: plant.seed, resolution: MAP });
  const levels = plant.lods.map((f) => {
    if (f >= 1) return { bark: arrays(tree.children[0].geometry), leaf: arrays(tree.children[1].geometry) };
    const lod = lib.createMeshLOD(tree, f);
    const out = { bark: arrays(lod.children[0].geometry), leaf: arrays(lod.children[1].geometry) };
    lod.dispose();
    return out;
  });
  const leafMat = tree.children[1].material;
  const barkMat = tree.children[0].material;
  const real = (t) => t?.image?.width > 2 ? pixels(t) : null;
  return {
    levels,
    leaf: { albedo: pixels(leafMat.map), orm: real(leafMat.aoMap) },
    bark: { albedo: real(barkMat.map), normal: real(barkMat.normalMap), orm: real(barkMat.aoMap) },
    credit: `${plant.species}, seed ${plant.seed}`,
  };
}

// ------------------------------------------------------------------------------------------------ Poly Haven

async function readImage(path) {
  const { data, info } = await sharp(path).ensureAlpha().resize(MAP, MAP, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  const out = new Float32Array(MAP * MAP * 4);
  for (let i = 0; i < out.length; i++) out[i] = data[i] / 255;
  return { data: out, width: info.width, height: info.height };
}

/** The first mesh of a Poly Haven glTF, as the arrays above. */
async function growPolyhaven(plant) {
  const cache = join(CACHE, 'polyhaven');
  const gltfPath = await fetchModel(cache, plant.polyhaven, '1k');
  const gltf = JSON.parse(await readFile(gltfPath, 'utf8'));
  const bin = await readFile(join(dirname(gltfPath), gltf.buffers[0].uri));
  const accessor = (i) => {
    const a = gltf.accessors[i];
    const v = gltf.bufferViews[a.bufferView];
    const size = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type];
    const Type = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array }[a.componentType];
    const off = (v.byteOffset ?? 0) + (a.byteOffset ?? 0);
    const stride = v.byteStride ? v.byteStride / Type.BYTES_PER_ELEMENT : size;
    const raw = new Type(bin.buffer, bin.byteOffset + off, (a.count - 1) * stride + size);
    const out = new (Type === Float32Array ? Float32Array : Uint32Array)(a.count * size);
    for (let i = 0; i < a.count; i++) for (let k = 0; k < size; k++) out[i * size + k] = raw[i * stride + k];
    return out;
  };
  const meshes = [];
  // Every primitive of every node, with the node's translation and scale (the scan is upright, in metres).
  for (const node of gltf.nodes) {
    if (node.mesh === undefined) continue;
    const t = node.translation ?? [0, 0, 0];
    const s = node.scale ?? [1, 1, 1];
    for (const p of gltf.meshes[node.mesh].primitives) {
      const position = accessor(p.attributes.POSITION);
      for (let i = 0; i < position.length; i++) position[i] = position[i] * s[i % 3] + t[i % 3];
      meshes.push({ position, normal: accessor(p.attributes.NORMAL), uv: accessor(p.attributes.TEXCOORD_0), index: accessor(p.indices) });
    }
  }
  // One mesh.
  const n = meshes.reduce((s, m) => s + m.position.length / 3, 0);
  const all = { position: new Float32Array(n * 3), normal: new Float32Array(n * 3), uv: new Float32Array(n * 2), colour: new Float32Array(n * 3).fill(1), wind: new Float32Array(n * 4), index: [] };
  let base = 0;
  for (const m of meshes) {
    all.position.set(m.position, base * 3);
    all.normal.set(m.normal, base * 3);
    all.uv.set(m.uv, base * 2);
    for (const i of m.index) all.index.push(i + base);
    base += m.position.length / 3;
  }
  all.index = Uint32Array.from(all.index);
  // Stand it on its foot.
  let low = Infinity;
  for (let i = 1; i < all.position.length; i += 3) low = Math.min(low, all.position[i]);
  for (let i = 1; i < all.position.length; i += 3) all.position[i] -= low;
  // Wind: a frond bends from its foot out to its tip. TreeGen's leaf wind (weight, phase, flex, span) from the
  // distance to the centre of the plant; the phase from the direction, so neighbouring fronds move together.
  let reach = 0;
  for (let i = 0; i < n; i++) reach = Math.max(reach, Math.hypot(all.position[i * 3], all.position[i * 3 + 1] * 0.6, all.position[i * 3 + 2]));
  for (let i = 0; i < n; i++) {
    const [x, y, zz] = [all.position[i * 3], all.position[i * 3 + 1], all.position[i * 3 + 2]];
    const r = Math.hypot(x, y * 0.6, zz) / reach;
    const angle = (Math.atan2(zz, x) / (2 * Math.PI) + 1) % 1;
    all.wind.set([Math.min(1, r * r * 1.4), Math.floor(angle * 7) / 7 + 0.05, 0.55, Math.min(1, reach * 0.8)], i * 4);
  }
  // glTF uvs start at the top left, like the images.
  const tex = await fetchTexture(cache, plant.polyhaven, '1k', { diff: 'Diffuse', alpha: 'Alpha', arm: 'arm' }, 'png');
  const diff = await readImage(tex.diff);
  const alpha = await readImage(tex.alpha);
  for (let i = 0; i < MAP * MAP; i++) diff.data[i * 4 + 3] = alpha.data[i * 4];
  const levels = plant.lods.map((f) => {
    if (f >= 1) return { bark: empty(), leaf: all };
    const target = Math.round((all.index.length / 3) * f) * 3;
    const [index] = MeshoptSimplifier.simplifyWithAttributes(all.index, all.position, 3, all.uv, 2, [0.5, 0.5], null, target, 0.05, []);
    return { bark: empty(), leaf: { ...all, index } };
  });
  return { levels, leaf: { albedo: diff, orm: await readImage(tex.arm) }, bark: { albedo: null, normal: null, orm: null }, credit: `Poly Haven ${plant.polyhaven} (CC0)` };
}

const empty = () => ({ position: new Float32Array(0), normal: new Float32Array(0), uv: new Float32Array(0), colour: new Float32Array(0), wind: new Float32Array(0), index: new Uint32Array(0) });

// ------------------------------------------------------------------------------------------------ maps

const toLinear = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toSrgb = (x) => (x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055);

function halve(img, size) {
  const n = size >> 1;
  const out = new Float32Array(n * n * 4);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) for (let c = 0; c < 4; c++) {
    const at = (yy, xx) => img[((y * 2 + yy) * size + x * 2 + xx) * 4 + c];
    out[(y * n + x) * 4 + c] = (at(0, 0) + at(0, 1) + at(1, 0) + at(1, 1)) / 4;
  }
  return out;
}

/** Share of texels whose alpha passes `cut` after scaling by `k`. */
function coverage(img, k, cut) {
  let n = 0;
  for (let i = 3; i < img.length; i += 4) if (img[i] * k >= cut) n++;
  return n / (img.length / 4);
}

/**
 * Mips of a leaf map: colour in linear light, averaged over the covered texels only and pushed into the gaps (no
 * white or black fringe at the cut), alpha scaled per level so the same share of texels passes the cut as at the
 * top (alpha-tested foliage otherwise thins out with distance; Castano, "Computing alpha mipmaps", 2010).
 */
function leafLevels(src, cut = 0.5) {
  const size = src.width;
  let rgba = new Float32Array(src.data.length);
  for (let i = 0; i < src.data.length; i += 4) {
    for (let c = 0; c < 3; c++) rgba[i + c] = toLinear(src.data[i + c]);
    rgba[i + 3] = src.data[i + 3];
  }
  const mask = new Uint8Array(size * size).map((_, i) => (rgba[i * 4 + 3] >= 0.25 ? 1 : 0));
  const filled = fillHoles({ data: rgba, size, channels: 4 }, mask);
  rgba = filled.data ?? rgba;
  for (let i = 0; i < size * size; i++) rgba[i * 4 + 3] = src.data[i * 4 + 3];
  const want = coverage(rgba, 1, cut);
  const levels = [];
  let cur = rgba;
  let s = size;
  for (;;) {
    let k = 1;
    if (levels.length) {
      let lo = 0.5, hi = 4;
      for (let it = 0; it < 18; it++) { const m = (lo + hi) / 2; if (coverage(cur, m, cut) < want) lo = m; else hi = m; }
      k = (lo + hi) / 2;
    }
    const out = new Float32Array(s * s * 4);
    for (let i = 0; i < s * s; i++) {
      for (let c = 0; c < 3; c++) out[i * 4 + c] = toSrgb(Math.min(1, cur[i * 4 + c])) * 255;
      out[i * 4 + 3] = Math.min(1, cur[i * 4 + 3] * k) * 255;
    }
    levels.push({ data: out, size: s });
    if (s <= 4) break;
    // Colour of the next level from covered texels only.
    const n = s >> 1;
    const next = new Float32Array(n * n * 4);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      let w = 0;
      const c3 = [0, 0, 0];
      let alpha = 0;
      const any = [0, 0, 0];
      for (let k2 = 0; k2 < 4; k2++) {
        const i = ((y * 2 + (k2 >> 1)) * s + x * 2 + (k2 & 1)) * 4;
        const a = cur[i + 3];
        alpha += a / 4;
        for (let c = 0; c < 3; c++) { c3[c] += cur[i + c] * a; any[c] += cur[i + c] / 4; }
        w += a;
      }
      const o = (y * n + x) * 4;
      for (let c = 0; c < 3; c++) next[o + c] = w > 1e-4 ? c3[c] / w : any[c];
      next[o + 3] = alpha;
    }
    cur = next;
    s = n;
  }
  return levels;
}

/** Plain mips: sRGB colour averaged in linear light, or data (normals) averaged as they are. */
function plainLevels(src, srgb) {
  let cur = new Float32Array(src.data.length);
  for (let i = 0; i < cur.length; i++) cur[i] = srgb && i % 4 !== 3 ? toLinear(src.data[i]) : src.data[i];
  const levels = [];
  for (let s = src.width; ; s >>= 1) {
    const out = new Float32Array(s * s * 4);
    for (let i = 0; i < out.length; i++) out[i] = (srgb && i % 4 !== 3 ? toSrgb(cur[i]) : cur[i]) * 255;
    if (!srgb) {
      // Normals renormalised per level.
      for (let i = 0; i < s * s; i++) {
        const v = [0, 1, 2].map((c) => out[i * 4 + c] / 127.5 - 1);
        const l = Math.hypot(...v) || 1;
        for (let c = 0; c < 3; c++) out[i * 4 + c] = (v[c] / l + 1) * 127.5;
      }
    }
    levels.push({ data: out, size: s });
    if (s <= 4) break;
    cur = halve(cur, s);
  }
  return levels;
}

const compress = (bytes) => zstdCompressSync(bytes, { params: { [z.ZSTD_c_compressionLevel]: 19, [z.ZSTD_c_contentSizeFlag]: 1 } });

/** One KTX2 array texture of BC7 blocks: `layers` = mip chains, one per layer, all of the same size. */
function ktxArray(layers, { srgb, weights, lambda }) {
  const count = layers[0].length;
  const packed = [];
  let memory = 0;
  for (let level = 0; level < count; level++) {
    const parts = layers.map((chain) => new Bc7Encoder({ weights, lambda: level < 2 ? lambda : lambda * 0.4 }).encode(chain[level].data, chain[level].size, chain[level].size));
    const all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    memory += all.length;
    packed.push({ levelData: new Uint8Array(compress(all)), uncompressedByteLength: all.length });
  }
  const size = layers[0][0].size;
  const bytes = write({
    vkFormat: srgb ? VK_FORMAT_BC7_SRGB_BLOCK : VK_FORMAT_BC7_UNORM_BLOCK, typeSize: 1,
    pixelWidth: size, pixelHeight: size, pixelDepth: 0, layerCount: layers.length, faceCount: 1, levelCount: count,
    supercompressionScheme: KHR_SUPERCOMPRESSION_ZSTD, levels: packed,
    dataFormatDescriptor: [{
      vendorId: 0, descriptorType: 0, versionNumber: 2, colorModel: 134, colorPrimaries: 1, transferFunction: srgb ? 2 : 1, flags: 0,
      texelBlockDimension: [3, 3, 0, 0], bytesPlane: [16, 0, 0, 0, 0, 0, 0, 0],
      samples: [{ bitOffset: 0, bitLength: 127, channelType: 0, samplePosition: [0, 0, 0, 0], sampleLower: 0, sampleUpper: 0xffffffff }],
    }],
    keyValue: { KTXwriter: 'swash flora pipeline' }, globalData: null,
  }, { keepWriter: true });
  return { bytes, memory };
}

/** Albedo times the occlusion of the ORM map (red), so the shader needs no third map. */
function withOcclusion(albedo, orm) {
  if (!orm) return albedo;
  const data = Float32Array.from(albedo.data);
  for (let i = 0; i < data.length; i += 4) {
    const ao = 0.35 + 0.65 * orm.data[i];
    for (let c = 0; c < 3; c++) data[i + c] = toSrgb(toLinear(data[i + c]) * ao);
  }
  return { ...albedo, data };
}

/** A grey stand-in map for plants without bark. */
const flat = (rgba) => ({ data: new Float32Array(BARK * BARK * 4).map((_, i) => rgba[i % 4]), width: BARK, height: BARK });

/** Halved until it is  wide. */
function shrink(img, size) {
  let { data, width } = img;
  while (width > size) { data = halve(data, width); width >>= 1; }
  return { data, width, height: width };
}

// ------------------------------------------------------------------------------------------------ geometry

const pack2x16snorm = (a, b) => ((Math.round(Math.max(-1, Math.min(1, a)) * 32767) & 0xffff) | ((Math.round(Math.max(-1, Math.min(1, b)) * 32767) & 0xffff) << 16)) >>> 0;
const pack4x8snorm = (a, b, c, d) => [a, b, c, d].reduce((w, v, i) => w | ((Math.round(Math.max(-1, Math.min(1, v)) * 127) & 0xff) << (8 * i)), 0) >>> 0;
const pack4x8unorm = (a, b, c, d) => [a, b, c, d].reduce((w, v, i) => w | ((Math.round(Math.max(0, Math.min(1, v)) * 255) & 0xff) << (8 * i)), 0) >>> 0;
const f16 = (() => {
  const f = new Float32Array(1);
  const u = new Uint32Array(f.buffer);
  return (v) => {
    f[0] = v;
    const x = u[0];
    const sign = (x >>> 16) & 0x8000;
    let e = ((x >>> 23) & 0xff) - 127 + 15;
    let m = x & 0x7fffff;
    if (e <= 0) return sign;
    if (e >= 31) return sign | 0x7c00;
    // Round to nearest.
    m += 0x1000;
    if (m & 0x800000) { m = 0; e++; }
    return sign | (e << 10) | (m >>> 13);
  };
})();

/** Bounds of all levels of a plant: min, max. */
function boundsOf(levels) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const l of levels) for (const part of [l.bark, l.leaf]) {
    for (let i = 0; i < part.position.length; i++) { min[i % 3] = Math.min(min[i % 3], part.position[i]); max[i % 3] = Math.max(max[i % 3], part.position[i]); }
  }
  return { min, max };
}

/** Centre of the leaves and the radius that holds nine in ten of them: the crown, as the shader shades it. */
function crownOf(leaf) {
  const n = leaf.position.length / 3;
  const c = [0, 0, 0];
  for (let i = 0; i < n * 3; i++) c[i % 3] += leaf.position[i] / n;
  const d = Array.from({ length: n }, (_, i) => Math.hypot(leaf.position[i * 3] - c[0], leaf.position[i * 3 + 1] - c[1], leaf.position[i * 3 + 2] - c[2])).sort((a, b) => a - b);
  return [...c, d[Math.floor(n * 0.9)] ?? 1];
}

/** Only the vertices an index list uses. */
function compact(part, index) {
  const remap = new Int32Array(part.position.length / 3).fill(-1);
  let n = 0;
  const idx = new Uint32Array(index.length);
  for (let i = 0; i < index.length; i++) { const v = index[i]; if (remap[v] < 0) remap[v] = n++; idx[i] = remap[v]; }
  const pick = (src, size) => {
    const out = new Float32Array(n * size);
    for (let i = 0; i < remap.length; i++) if (remap[i] >= 0) out.set(src.subarray(i * size, i * size + size), remap[i] * size);
    return out;
  };
  return { position: pick(part.position, 3), normal: pick(part.normal, 3), uv: pick(part.uv, 2), colour: pick(part.colour, 3), wind: pick(part.wind, 4), index: idx };
}

function simplifyBark(part, most) {
  const tris = part.index.length / 3;
  if (tris <= most) return part;
  const [index] = MeshoptSimplifier.simplify(part.index, part.position, 3, most * 3, 0.08, []);
  return compact(part, index);
}

// ------------------------------------------------------------------------------------------------ main

const lib = PLANTS.some((p) => p.species) ? await treegen() : null;
await mkdir(OUT, { recursive: true });
const words = [];
const indices = [];
const species = [];
const leafLayers = [];
const barkLayers = [];
const normalLayers = [];
for (const plant of PLANTS) {
  if (only.length && !only.includes(plant.id)) continue;
  const t0 = performance.now();
  const grown = plant.species ? await growTreegen(lib.lib, plant) : await growPolyhaven(plant);
  const levels = grown.levels.map((l, i) => ({ bark: simplifyBark(l.bark, plant.bark?.[i] ?? Infinity), leaf: l.leaf }));
  const { min, max } = boundsOf(levels);
  const centre = min.map((v, i) => (v + max[i]) / 2);
  const half = max.map((v, i) => Math.max((v - min[i]) / 2, 1e-3));
  let radius = 0;
  for (const l of levels) for (const part of [l.bark, l.leaf]) for (let i = 0; i < part.position.length; i += 3) {
    radius = Math.max(radius, Math.hypot(part.position[i], part.position[i + 1] - max[1] / 2, part.position[i + 2]));
  }
  const height = max[1];
  const crown = crownOf(levels[0].leaf);
  const ranges = levels.map((l) => {
    const out = {};
    for (const name of ['bark', 'leaf']) {
      const part = l[name];
      const base = words.length / 6;
      const n = part.position.length / 3;
      for (let i = 0; i < n; i++) {
        const p = [0, 1, 2].map((k) => (part.position[i * 3 + k] - centre[k]) / half[k]);
        const nl = Math.hypot(part.normal[i * 3], part.normal[i * 3 + 1], part.normal[i * 3 + 2]) || 1;
        // Colour tints of TreeGen reach about 1.9: stored halved.
        const c = [0, 1, 2].map((k) => (part.colour[i * 3 + k] * (name === 'leaf' ? plant.tone?.[k] ?? 1 : 1)) / 2);
        // Sway weight of the whole plant: TreeGen's (height share squared), kept per vertex so a leaning trunk bends right.
        const sway = Math.max(0, Math.min(1, part.position[i * 3 + 1] / height));
        words.push(
          pack2x16snorm(p[0], p[1]),
          pack2x16snorm(p[2], sway * 2 - 1),
          pack4x8snorm(part.normal[i * 3] / nl, part.normal[i * 3 + 1] / nl, part.normal[i * 3 + 2] / nl, 0),
          (f16(part.uv[i * 2]) | (f16(part.uv[i * 2 + 1]) << 16)) >>> 0,
          pack4x8unorm(c[0], c[1], c[2], 0),
          pack4x8unorm(part.wind[i * 4], part.wind[i * 4 + 1], part.wind[i * 4 + 2], part.wind[i * 4 + 3]),
        );
      }
      const first = indices.length;
      for (const v of part.index) indices.push(v + base);
      out[name] = { first, count: part.index.length };
    }
    return out;
  });
  const layer = leafLayers.length;
  leafLayers.push(leafLevels(withOcclusion(grown.leaf.albedo, grown.leaf.orm)));
  barkLayers.push(plainLevels(shrink(withOcclusion(grown.bark.albedo ?? flat([0.35, 0.3, 0.25, 1]), grown.bark.orm), BARK), true));
  normalLayers.push(plainLevels(shrink(grown.bark.normal ?? flat([0.5, 0.5, 1, 1]), BARK), false));
  species.push({
    id: plant.id, credit: grown.credit, layer, height: +height.toFixed(3), radius: +radius.toFixed(3),
    centre: centre.map((v) => +v.toFixed(4)), half: half.map((v) => +v.toFixed(4)),
    crown: crown.map((v) => +v.toFixed(3)), roughness: plant.roughness, transmit: plant.transmit, swing: plant.swing ?? 1,
    lods: ranges.map((r, i) => ({ factor: plant.lods[i], bark: r.bark, leaf: r.leaf, triangles: (r.bark.count + r.leaf.count) / 3 })),
  });
  console.log(`${plant.id.padEnd(10)} ${(performance.now() - t0).toFixed(0).padStart(6)} ms  triangles ${species.at(-1).lods.map((l) => l.triangles).join(' / ')}  height ${height.toFixed(1)} m`);
}

const vertexBytes = new Uint32Array(words);
const indexBytes = new Uint32Array(indices);
const blob = new Uint8Array(vertexBytes.byteLength + indexBytes.byteLength);
blob.set(new Uint8Array(vertexBytes.buffer), 0);
blob.set(new Uint8Array(indexBytes.buffer), vertexBytes.byteLength);
const packedBlob = compress(blob);
await writeFile(join(OUT, 'flora.bin.zst'), packedBlob);
const leaves = ktxArray(leafLayers, { srgb: true, weights: [1, 1, 1, 1.5], lambda: 60 });
const bark = ktxArray(barkLayers, { srgb: true, weights: [1, 1, 1, 0], lambda: 120 });
const normals = ktxArray(normalLayers, { srgb: false, weights: [1, 1, 0.4, 0], lambda: 120 });
await writeFile(join(OUT, 'leaves.ktx2'), leaves.bytes);
await writeFile(join(OUT, 'bark.ktx2'), bark.bytes);
await writeFile(join(OUT, 'bark-normal.ktx2'), normals.bytes);
await mkdir(dirname(MANIFEST), { recursive: true });
await writeFile(MANIFEST, JSON.stringify({
  generator: `tools/assets/flora.mjs, TreeGen Studio ${lib?.version ?? '-'}`,
  vertices: vertexBytes.length / 6, indices: indexBytes.length, bytes: blob.byteLength, map: MAP, barkMap: BARK, species,
}, null, 1) + '\n');
const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
console.log(`geometry ${kb(blob.byteLength)} -> ${kb(packedBlob.length)}; leaves ${kb(leaves.bytes.length)} (GPU ${kb(leaves.memory)}), bark ${kb(bark.bytes.length)}, normals ${kb(normals.bytes.length)}`);
