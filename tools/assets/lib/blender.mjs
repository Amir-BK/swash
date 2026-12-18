/** Runs the headless Blender scripts and keeps their output until a recipe or a script changes. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'blender');

/** Set BLENDER to the executable if it is not in one of the usual places. Needs Blender 5.x. */
export function findBlender() {
  const candidates = [process.env.BLENDER];
  for (const root of ['C:/Program Files/Blender Foundation', '/Applications', '/opt']) {
    if (!existsSync(root)) continue;
    for (const d of readdirSync(root).filter((n) => /blender/i.test(n)).sort().reverse()) {
      candidates.push(join(root, d, 'blender.exe'), join(root, d, 'Contents/MacOS/Blender'), join(root, d, 'blender'));
    }
  }
  for (const steam of ['C:/Steam', 'C:/Program Files (x86)/Steam', 'D:/Steam', 'D:/SteamLibrary']) {
    candidates.push(join(steam, 'steamapps/common/Blender/blender.exe'));
  }
  candidates.push('/usr/bin/blender');
  const found = candidates.find((p) => p && existsSync(p));
  if (!found) throw new Error('Blender not found, set the BLENDER environment variable');
  return found;
}

/**
 * @param {{ id: string, script: string, modules: string[], config: object }} job
 * @returns {Promise<{ dir: string, key: string, seconds: number }>} folder with the raw arrays; seconds is 0 for a cache hit
 */
export async function runBlender(blender, cacheDir, job, { force = false } = {}) {
  const hash = createHash('sha256');
  // Absolute cache paths must not influence the key.
  hash.update(JSON.stringify(job.config, (k, v) => (k === 'gltf' ? undefined : v)));
  for (const file of [job.script, ...job.modules].sort()) hash.update(await readFile(join(SCRIPTS, file)));
  const key = hash.digest('hex').slice(0, 16);
  const dir = join(cacheDir, 'bake', job.id);
  const stamp = join(dir, 'key.txt');
  if (!force && (await readFile(stamp, 'utf8').catch(() => '')) === key) return { dir, key, seconds: 0 };

  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify(job.config, null, 1));
  const start = Date.now();
  await new Promise((resolve, reject) => {
    const args = ['-b', '--factory-startup', '--python-exit-code', '1', '-P', join(SCRIPTS, job.script), '--', configPath, dir];
    const p = spawn(blender, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    // Bakes run for minutes, so they give way to whoever is using the machine.
    try { if (p.pid) setPriority(p.pid, constants.priority.PRIORITY_LOW); } catch { /* already finished or not allowed */ }
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', async (code) => {
      await writeFile(join(dir, 'log.txt'), out);
      if (code) reject(new Error(`${job.id}: Blender failed, see ${join(dir, 'log.txt')}\n${out.slice(-1200)}`));
      else resolve();
    });
  });
  await writeFile(stamp, key);
  return { dir, key, seconds: (Date.now() - start) / 1000 };
}
