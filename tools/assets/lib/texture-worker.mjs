/** Worker: one raw bake in, one KTX2 file out. */
import { readFileSync, writeFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { albedoLevels, fillHoles, fromU16, growMask, normalLevels, surfaceLevels } from './images.mjs';
import { encodeKtx2 } from './ktx.mjs';

/** Colour errors count the way the eye sees them; for normals every axis is equal. */
const PRESETS = {
  albedo: { srgb: true, weights: [0.6, 1, 0.4, 0.35] },
  normal: { srgb: false, weights: [1, 1, 1, 0] },
  surface: { srgb: false, weights: [1, 0.8, 0.5, 0.3] },
};

function build({ dir, map, size, target, flecks }) {
  const raw = (name, channels) => fromU16(readFileSync(`${dir}/${name}.u16`), size, channels);
  const covered = new Uint8Array(readFileSync(`${dir}/coverage.u8`));
  // The bake extends every chart a little; that data beats an interpolated fill.
  const mask = growMask(covered, size, Math.max(2, Math.round(size / 400)));
  if (map === 'albedo') {
    const img = fillHoles(raw('albedo', 4), mask);
    const levels = albedoLevels(img, covered, flecks);
    return { levels, covered };
  }
  const normal = fillHoles(raw('normal', 3), mask);
  if (map === 'normal') return { levels: normalLevels(normal), covered };
  return { levels: surfaceLevels(fillHoles(raw('surface', 4), mask), normal, target), covered };
}

function angularError(levels, top, covered) {
  const { data, size } = levels[0];
  const bins = new Uint32Array(1800);
  let sum = 0;
  let n = 0;
  for (let i = 0; i < size * size; i++) {
    if (!covered[i]) continue;
    let dot = 0;
    let a2 = 0;
    let b2 = 0;
    for (let c = 0; c < 3; c++) {
      const a = top[i * 4 + c] / 127.5 - 1;
      const b = data[i * 4 + c] / 127.5 - 1;
      dot += a * b;
      a2 += a * a;
      b2 += b * b;
    }
    const deg = (Math.acos(Math.min(1, dot / Math.sqrt(a2 * b2))) * 180) / Math.PI;
    sum += deg;
    n++;
    bins[Math.min(1799, Math.floor(deg * 10))]++;
  }
  let left = n * 0.05;
  let p95 = 0;
  for (let b = 1799; b >= 0 && left > 0; b--) {
    left -= bins[b];
    p95 = b / 10;
  }
  return { mean: sum / n, p95 };
}

/** Average colour of the covered texels with flecks applied is handy for far away stand-ins: linear rgb. */
function meanColour(levels) {
  const px = levels[levels.length - 1].data;
  const lin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return [0, 1, 2].map((c) => Number(lin(px[c] / 255).toFixed(4)));
}

parentPort.on('message', (task) => {
  try {
    const start = Date.now();
    const { levels, covered } = build(task);
    const r = encodeKtx2(levels, { ...PRESETS[task.map], lambda: task.lambda });
    writeFileSync(task.out, r.bytes);
    parentPort.postMessage({
      id: task.id,
      map: task.map,
      size: levels[0].size,
      bytes: r.bytes.length,
      memory: r.memory,
      rmse: r.rmse.map((e) => Number(e.toFixed(2))),
      angle: task.map === 'normal' ? angularError(levels, r.top, covered) : null,
      mean: task.map === 'albedo' ? meanColour(levels) : null,
      seconds: (Date.now() - start) / 1000,
    });
  } catch (e) {
    parentPort.postMessage({ id: task.id, map: task.map, error: e.stack });
  }
});
