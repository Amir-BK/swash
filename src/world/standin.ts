/** Procedural stones that stand in until the scanned ones are loaded. */
import { BufferAttribute, BufferGeometry, IcosahedronGeometry } from 'three/webgpu';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Surfaces } from '../render/materials/surfaces.ts';
import { random } from './layout.ts';
import type { SolidAsset } from './Scenery.ts';

function stone(seed: number, detail: number): BufferGeometry {
  const r = random(seed);
  const waves = Array.from({ length: 14 }, (_, i) => {
    const f = 1.2 + i * 0.5;
    return { x: (r() - 0.5) * 2 * f, y: (r() - 0.5) * 2 * f, z: (r() - 0.5) * 2 * f, p: 6.28 * r(), a: 0.11 / (1 + i * 0.45) };
  });
  const squash = [1, 0.62 + 0.2 * r(), 0.74 + 0.2 * r()];
  const raw = new IcosahedronGeometry(1, detail);
  raw.deleteAttribute('normal');
  raw.deleteAttribute('uv');
  const g = mergeVertices(raw, 1e-4);
  const pos = g.getAttribute('position') as BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const [x, y, z] = [pos.getX(i), pos.getY(i), pos.getZ(i)];
    let d = 1;
    for (const w of waves) d += w.a * Math.sin(w.x * x + w.y * y + w.z * z + w.p);
    pos.setXYZ(i, x * d * squash[0], y * d * squash[1], z * d * squash[2]);
  }
  g.computeVertexNormals();
  return g;
}

export function standinStones(surfaces: Surfaces): SolidAsset[] {
  const material = surfaces.solid({
    name: 'standin_stone', params: '', args: {}, call: '',
    code: `fn standin_stone(local: vec3f, p: vec3f, n: vec3f, data: vec4f, wet: f32, pixel: vec4f) -> Solid {
  let q = local * 3.0 + data.x * 17.0;
  let t = 0.5 + 0.5 * gnoise(q.xy + q.z) + 0.3 * gnoise(q.yz * 5.0);
  let speck = gnoise((q.xy + q.zz) * 40.0);
  let dry = mix(vec3f(0.36, 0.31, 0.26), vec3f(0.50, 0.43, 0.35), t) * (1.0 + 0.25 * speck);
  return Solid(mix(dry, dry * dry * 1.05, wet), n, mix(0.85, 0.32, wet), mix(0.035, 0.03, wet), 1.0);
}` });
  return [11, 23, 37, 52, 68].map((seed, i) => {
    const lods = [stone(seed, 22), stone(seed, 11), stone(seed, 5)];
    const low = stone(seed, 4);
    const hull = new Float32Array((stone(seed, 2).getAttribute('position') as BufferAttribute).array);
    low.computeBoundingBox();
    const b = low.boundingBox!;
    return { id: `standin-${i}`, kinds: ['boulder', 'rock', 'stone', 'pebble'], lods, low, hull, size: Math.max(b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z), material };
  });
}
