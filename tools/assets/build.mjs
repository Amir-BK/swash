/**
 * Builds every rock, shell and piece of driftwood from CC0 scans.
 *
 *   node tools/assets/build.mjs [--only id,id] [--jobs 1] [--workers 4] [--force] [--bake-only]
 *
 * Stages: download (Poly Haven) -> Blender (sculpt, unwrap, bake) -> pack (levels of detail, hull, BC7 textures).
 * Downloads and bakes are cached in tools/assets/.cache, both stages only rerun what changed. Results go to
 * public/assets/rocks and src/world/rocks/manifest.json. Needs Node 22.15 or newer and Blender 5.
 *
 * The defaults leave the machine usable for other work: one Blender process (about 3 GB of memory plus the GPU), four
 * encoder threads, everything at low priority. --jobs and --workers speed it up on an idle machine.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { PEBBLES, SCANS, SHELLS, STONES } from './catalogue.mjs';
import { findBlender, runBlender } from './lib/blender.mjs';
import { DETAIL_TILE, detailLevels } from './lib/detail.mjs';
import { packPebbles, packSolid } from './lib/pack.mjs';
import { encodeRgba8 } from './lib/ktx.mjs';
import { fetchModel } from './lib/polyhaven.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../..');
const CACHE = join(HERE, '.cache');
const OUT = join(ROOT, 'public/assets/rocks');
const MANIFEST = join(ROOT, 'src/world/rocks/manifest.json');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const value = (name, fallback) => (flag(name) ? argv[argv.indexOf(`--${name}`) + 1] : fallback);
const only = value('only', '').split(',').filter(Boolean);

/** Error budget per map, see Bc7Encoder.lambda. Large maps are looked at from further away per texel. */
const LAMBDA = {
  large: { albedo: 150, normal: 150, surface: 100 },
  other: { albedo: 100, normal: 90, surface: 80 },
};

async function pool(items, size, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

/** Every catalogue entry as one Blender job. */
async function jobOf(recipe) {
  const source = recipe.source && await fetchModel(CACHE, recipe.source.model, recipe.source4k ? '4k' : '2k');
  const config = source ? { ...recipe, gltf: source } : recipe;
  const common = ['kit.py', 'surface.py', 'bake.py', 'pack.py', 'export.py'];
  if (STONES.includes(recipe)) return { id: recipe.id, script: 'stone.py', modules: [...common, 'sculpt.py'], config };
  if (SHELLS.includes(recipe)) return { id: recipe.id, script: 'shells.py', modules: common, config };
  if (SCANS.includes(recipe)) return { id: recipe.id, script: 'scan.py', modules: ['kit.py', 'bake.py', 'pack.py', 'export.py'], config };
  return { id: recipe.id, script: 'pebbles.py', modules: [...common, 'sculpt.py'], config };
}

/** Texture jobs for a set of worker threads. */
function textureFarm(count) {
  const url = new URL('./lib/texture-worker.mjs', import.meta.url);
  const idle = [];
  const waiting = [];
  const all = Array.from({ length: count }, () => new Worker(url));
  const next = (worker) => {
    const job = waiting.shift();
    if (!job) return idle.push(worker);
    worker.once('message', (r) => {
      next(worker);
      if (r.error) job.reject(new Error(`${r.id} ${r.map}: ${r.error}`));
      else job.resolve(r);
    });
    worker.postMessage(job.task);
  };
  all.forEach(next);
  return {
    run: (task) => new Promise((resolve, reject) => {
      waiting.push({ task, resolve, reject });
      if (idle.length) next(idle.pop());
    }),
    close: () => Promise.all(all.map((w) => w.terminate())),
  };
}

async function libraryHash() {
  const h = createHash('sha256');
  for (const f of ['bc7', 'geometry', 'glb', 'images', 'ktx', 'pack', 'texture-worker']) h.update(await readFile(join(HERE, 'lib', `${f}.mjs`)));
  return h.digest('hex');
}

setPriority(constants.priority.PRIORITY_LOW);
const blender = findBlender();
const recipes = [...STONES, ...SHELLS, ...SCANS, PEBBLES].filter((r) => !only.length || only.includes(r.id));
const library = await libraryHash();
await mkdir(OUT, { recursive: true });
await mkdir(join(CACHE, 'pack'), { recursive: true });
const farm = flag('bake-only') ? null : textureFarm(Number(value('workers', 4)));
const packs = [];

async function pack(recipe, bake) {
  const lambda = LAMBDA[recipe.sizeClass] ?? LAMBDA.other;
  const key = createHash('sha256').update(JSON.stringify([2, bake.key, library, lambda, recipe.scale, recipe.sizeClass, recipe.fleck])).digest('hex').slice(0, 16);
  const stamp = join(CACHE, 'pack', `${recipe.id}.json`);
  const files = { mesh: `${recipe.id}.glb`, albedo: `${recipe.id}_albedo.ktx2`, normal: `${recipe.id}_normal.ktx2`, surface: `${recipe.id}_surface.ktx2` };
  const before = await readFile(stamp, 'utf8').then(JSON.parse).catch(() => null);
  const present = await Promise.all(Object.values(files).map((f) => stat(join(OUT, f)).then(() => true, () => false)));
  if (!flag('force') && before?.key === key && present.every(Boolean)) return before.entry;

  const start = Date.now();
  const meta = JSON.parse(await readFile(join(bake.dir, 'meta.json'), 'utf8'));
  const size = meta.texture;
  const maps = await Promise.all(['albedo', 'normal', 'surface'].map((map) => farm.run({
    id: recipe.id, map, dir: bake.dir, size, target: size >> 1, flecks: recipe.fleck, lambda: lambda[map], out: join(OUT, files[map]),
  })));
  const build = recipe === PEBBLES ? packPebbles : packSolid;
  const { glb, entry } = await build(recipe, bake.dir, meta);
  await writeFile(join(OUT, files.mesh), glb);
  const [albedo, normal, surface] = maps;
  entry.files = files;
  entry.textureSize = { albedo: albedo.size, normal: normal.size, surface: surface.size };
  entry.gpuBytes = albedo.memory + normal.memory + surface.memory;
  entry.meanAlbedo = albedo.mean;
  entry.bytes = { mesh: glb.length, albedo: albedo.bytes, normal: normal.bytes, surface: surface.bytes };
  const bytes = glb.length + maps.reduce((s, m) => s + m.bytes, 0);
  console.log(`pack  ${recipe.id.padEnd(16)} ${((Date.now() - start) / 1000).toFixed(0)} s  ${(bytes / 1e6).toFixed(2)} MB (mesh ${(glb.length / 1e6).toFixed(2)}, ${maps.map((m) => `${m.map} ${(m.bytes / 1e6).toFixed(2)}`).join(', ')})`
    + `  albedo rmse ${albedo.rmse.join('/')}  normal ${normal.angle.mean.toFixed(2)} deg, p95 ${normal.angle.p95}  ${entry.report ?? ''}`);
  delete entry.report;
  await writeFile(stamp, JSON.stringify({ key, entry }));
  return entry;
}

await pool(recipes, Number(value('jobs', 1)), async (recipe) => {
  const bake = await runBlender(blender, CACHE, await jobOf(recipe), { force: flag('force') });
  console.log(`bake  ${recipe.id.padEnd(16)} ${bake.seconds ? `${bake.seconds.toFixed(0)} s` : 'cached'}`);
  // Packing runs next to the following Blender job.
  if (farm) packs.push(pack(recipe, bake));
});

if (farm) {
  const entries = new Map((await Promise.all(packs)).map((e) => [e.id, e]));
  await farm.close();
  const order = [...STONES, ...SHELLS, ...SCANS, PEBBLES].map((r) => r.id);
  // A partial build keeps the other entries.
  const old = await readFile(MANIFEST, 'utf8').then(JSON.parse).catch(() => ({ rocks: [], pebbles: null }));
  for (const e of [...old.rocks, old.pebbles].filter(Boolean)) if (!entries.has(e.id) && order.includes(e.id)) entries.set(e.id, e);

  const detail = join(OUT, 'detail.ktx2');
  const detailKey = createHash('sha256').update(await readFile(join(HERE, 'lib/detail.mjs'))).digest('hex');
  const detailStamp = join(CACHE, 'pack/detail.txt');
  if (await readFile(detailStamp, 'utf8').catch(() => '') !== detailKey || !await stat(detail).catch(() => null)) {
    await writeFile(detail, encodeRgba8(detailLevels()).bytes);
    await writeFile(detailStamp, detailKey);
  }

  const manifest = {
    note: 'Generated by tools/assets/build.mjs. Metres, Y up, origin at the centre of mass.',
    detail: { file: 'detail.ktx2', tile: DETAIL_TILE, bytes: (await stat(detail)).size },
    rocks: order.filter((id) => id !== PEBBLES.id).map((id) => entries.get(id)).filter(Boolean),
    pebbles: entries.get(PEBBLES.id) ?? null,
  };
  await mkdir(dirname(MANIFEST), { recursive: true });
  await writeFile(MANIFEST, `${JSON.stringify(manifest, (k, v) => (typeof v === 'number' && !Number.isInteger(v) ? Number(v.toPrecision(6)) : v), 1)}\n`);

  // Files of recipes that no longer exist.
  const used = new Set(['detail.ktx2', ...manifest.rocks.flatMap((e) => Object.values(e.files)), ...Object.values(manifest.pebbles?.files ?? {})]);
  let total = 0;
  for (const f of await readdir(OUT)) {
    if (!used.has(f)) await rm(join(OUT, f));
    else total += (await stat(join(OUT, f))).size;
  }
  const memory = [...manifest.rocks, manifest.pebbles].filter(Boolean).reduce((s, e) => s + e.gpuBytes, 0);
  console.log(`total ${(total / 1e6).toFixed(1)} MB on disk, ${(memory / 1e6).toFixed(0)} MB of textures on the GPU`);
}
