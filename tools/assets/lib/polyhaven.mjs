/**
 * Downloads CC0 assets from Poly Haven into the local cache.
 * Every file is checked against the md5 the API publishes, so a broken or
 * altered download never reaches the pipeline.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';

const API = 'https://api.polyhaven.com';
const HEADERS = { 'user-agent': 'asset-fetch/1.0' };

const md5 = (buf) => createHash('md5').update(buf).digest('hex');

async function get(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url, { headers: HEADERS });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (attempt >= 4) throw new Error(`${url}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
}

async function cached(path, expectedMd5, url) {
  const have = await readFile(path).catch(() => null);
  if (have && (!expectedMd5 || md5(have) === expectedMd5)) return have;
  const buf = await get(url);
  if (expectedMd5 && md5(buf) !== expectedMd5) throw new Error(`${url}: checksum mismatch`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.part`, buf);
  await rename(`${path}.part`, path);
  return buf;
}

/** Names come from a remote API: keep them inside the target folder. */
function safeJoin(dir, name) {
  const p = normalize(join(dir, name));
  if (!p.startsWith(normalize(dir) + sep)) throw new Error(`unsafe path in remote listing: ${name}`);
  return p;
}

async function listing(cacheDir, id) {
  return JSON.parse((await cached(join(cacheDir, 'api', `${id}.json`), null, `${API}/files/${id}`)).toString('utf8'));
}

/** glTF plus all referenced files. Returns the path of the .gltf file. */
export async function fetchModel(cacheDir, id, resolution = '4k') {
  const files = await listing(cacheDir, id);
  const entry = files.gltf?.[resolution]?.gltf;
  if (!entry) throw new Error(`${id}: no glTF at ${resolution}`);
  const dir = join(cacheDir, 'src', `${id}_${resolution}`);
  const jobs = Object.entries(entry.include).map(([name, f]) => cached(safeJoin(dir, name), f.md5, f.url));
  const gltf = join(dir, `${id}.gltf`);
  jobs.push(cached(gltf, entry.md5, entry.url));
  await Promise.all(jobs);
  return gltf;
}

/** Single maps of a texture asset, e.g. { diff: 'Diffuse', nor: 'nor_gl' }. Returns local paths. */
export async function fetchTexture(cacheDir, id, resolution, maps, format = 'png') {
  const files = await listing(cacheDir, id);
  const dir = join(cacheDir, 'src', `${id}_${resolution}`);
  const out = {};
  await Promise.all(Object.entries(maps).map(async ([key, map]) => {
    const f = files[map]?.[resolution]?.[format];
    if (!f) throw new Error(`${id}: no ${map} at ${resolution} as ${format}`);
    out[key] = join(dir, `${key}.${format}`);
    await cached(out[key], f.md5, f.url);
  }));
  return out;
}
