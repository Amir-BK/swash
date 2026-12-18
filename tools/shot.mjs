#!/usr/bin/env node
/**
 * Headless capture on the real GPU.
 *
 *   node tools/shot.mjs --url "/?quality=high" --out shots/a.png --eval "await swash.advance(4)"
 *   node tools/shot.mjs --url /lab/sky/ --script my-steps.mjs
 *   node tools/shot.mjs --url "/?quality=low" --init tools/gpu-load.js --eval "gpuLoad.report()"
 *
 * A step script default-exports async ({ page, shot, sleep, log }) => {}, where
 * shot(path) saves a PNG. Page errors, WGSL errors and GPU validation errors are
 * printed and turn the exit code to 1. With --first the next free slot is ours.
 *
 * Under automation the app shows the bare scene: no interface unless the address has ?ui (then wait
 * for window.__entered, the start screen takes a few seconds), and the camera holds the start view or
 * the last swash.look() until real input (a key of the controls, a press, the wheel, a mouse move over
 * the picture) or swash.pin(false). All address flags are listed at the top of src/main.ts.
 *
 * Moving time on (App.debug in src/app/App.ts): swash.advance(s, frames) simulates without drawing and then
 * draws `frames` frames, and also lights the lagoon's campfire; swash.play(s) simulates and draws every frame as a
 * visitor sees it. Both are throttled to at most 30 frames a second and a quarter of the GPU's time, with exactly the
 * same simulation steps. For stills: swash.advance(10, 1), swash.look(...), swash.advance(0.02, 1), then
 * swash.photo() (the blob as base64 out of page.evaluate). play() is for what only shows frame by frame
 * (thrown and carried things, spray, the lens under water).
 *
 * Captures share the machine with other work. At most SWASH_SLOTS (2) captures run at
 * once, a run above 1920x1080 or with --uncapped runs alone, and every run rests a moment
 * (SWASH_REST ms, default 2000) before it frees its slot.
 */
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { constants, setPriority, tmpdir } from 'node:os';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith('--')) args[a.slice(2)] = process.argv[i + 1]?.startsWith('--') || process.argv[i + 1] === undefined ? true : process.argv[++i];
}
// Git Bash rewrites a leading slash into a Windows path; undo that and allow "lab/x/" as well.
const url = '/' + String(args.url ?? '').replace(/^[A-Za-z]:[\\/](?:Program Files[\\/]Git[\\/])?/, '').replace(/^\/+/, '');
const [w, h] = String(args.size ?? '1920x1080').split('x').map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Big or uncapped runs keep the GPU busy for long: they run alone.
const alone = w * h > 1920 * 1080 || Boolean(args.uncapped);

// Captures share one machine with whoever is working on it: they queue up instead of running
// side by side (SWASH_SLOTS sets how many may overlap) and give way to everything else.
try { setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here */ }
const slotFile = (i) => resolve(tmpdir(), `swash-shot-slot-${i}`);
const firstFile = resolve(tmpdir(), 'swash-shot-first');
const aloneFile = resolve(tmpdir(), 'swash-shot-alone');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const ownerOf = async (file) => Number(await readFile(file, 'utf8').catch(() => '0'));
async function dropStale(file) {
  // A crashed run leaves its file behind. An empty one may just be in the making.
  const owner = await ownerOf(file);
  const age = Date.now() - (await stat(file).then((f) => f.mtimeMs, () => Date.now()));
  if (owner ? !alive(owner) : age > 5000) await rm(file, { force: true }).catch(() => {});
}
const held = [];
let lonely = false;
process.on('exit', () => {
  for (const i of held) { try { rmSync(slotFile(i), { force: true }); } catch { /* already gone */ } }
  try { if (lonely && Number(readFileSync(aloneFile, 'utf8')) === process.pid) rmSync(aloneFile, { force: true }); } catch { /* already gone */ }
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));
async function takeSlots() {
  const slots = Math.max(1, Number(process.env.SWASH_SLOTS ?? 2));
  const need = alone ? slots : 1;
  // A run that has to be alone queues like the others, --first or not, so that two of them
  // can never wait for each other.
  const priority = args.first && !alone;
  const start = Date.now();
  if (priority) await writeFile(firstFile, String(process.pid));
  for (let told = false; ; ) {
    // Who goes first: a --first run, then a run that has to be alone. It keeps what it holds
    // while it waits, so it gets the machine as soon as the others are done.
    const first = priority ? 0 : await ownerOf(firstFile);
    let lone = await ownerOf(aloneFile);
    if (lone && lone !== process.pid && !alive(lone)) { await rm(aloneFile, { force: true }).catch(() => {}); lone = 0; }
    if (alone && !lone) {
      try { await writeFile(aloneFile, String(process.pid), { flag: 'wx' }); lone = process.pid; lonely = true; } catch { lone = -1; /* another one was faster */ }
    }
    if (alone && lone !== process.pid && held.length) {
      // Only the one that owns the turn may hold slots while it waits.
      for (const i of held.splice(0)) await rm(slotFile(i), { force: true }).catch(() => {});
    }
    const blocked = (first && alive(first)) || (!priority && lone && lone !== process.pid);
    for (let i = 0; !blocked && i < slots && held.length < need; i++) {
      if (held.includes(i)) continue;
      try { await writeFile(slotFile(i), String(process.pid), { flag: 'wx' }); held.push(i); } catch { await dropStale(slotFile(i)); }
    }
    if (held.length >= need) {
      if (priority) await rm(firstFile, { force: true }).catch(() => {});
      if (told) console.log(`[shot] waited ${((Date.now() - start) / 1000).toFixed(0)} s for ${alone ? 'the machine to be free (this run runs alone)' : 'a free slot'}`);
      return;
    }
    if (!told) console.log(`[shot] other captures are running, waiting for ${alone ? 'all of them to end, big or uncapped runs run alone' : 'a free slot'} (this is not a hang)`);
    told = true;
    await sleep(250 + Math.random() * 350);
  }
}
await takeSlots();

// A private dependency cache per run keeps parallel captures from racing each other.
const cacheDir = resolve(tmpdir(), `swash-vite-${process.pid}`);
let server = null;
let origin = args.origin;
if (!origin) {
  process.env.NO_HMR = '1';
  // Windows reserves some ports (5357 for one): there listen() fails with EACCES instead of moving on.
  for (let attempt = 0; ; attempt++) {
    server = await createServer({ cacheDir, server: { port: 5200 + Math.floor(Math.random() * 700), strictPort: false, hmr: false, watch: null }, logLevel: 'error', clearScreen: false });
    try { await server.listen(); break; } catch (e) {
      await server.close().catch(() => {});
      if (e?.code !== 'EACCES' || attempt >= 5) throw e;
    }
  }
  origin = server.resolvedUrls.local[0].replace(/\/$/, '');
}

const browser = await chromium.launch({
  channel: 'chrome', headless: args.headed ? false : true,
  args: ['--enable-unsafe-webgpu', '--enable-gpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu', '--enable-webgpu-developer-features',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--autoplay-policy=no-user-gesture-required',
    ...(args.uncapped ? ['--disable-gpu-vsync', '--disable-frame-rate-limit'] : [])],
});
let errors = 0;
const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: Number(args.dpr ?? 1) });
page.on('console', (m) => {
  const t = m.text();
  if (m.location().url.endsWith('/favicon.ico') || t.includes('crbug.com/369219127')) return;
  if (m.type() === 'error') errors++;
  if (m.type() === 'error' || m.type() === 'warning' || args.verbose || t.startsWith('[log]')) console.log(`[${m.type()}] ${t.slice(0, 1600)}`);
});
page.on('pageerror', (e) => { errors++; console.log('[pageerror]', e.stack ?? e.message); });

let shots = 0;
const shot = async (path, opts = {}) => {
  shots++;
  const out = resolve(path);
  await mkdir(dirname(out), { recursive: true });
  await page.screenshot({ path: out, ...(out.endsWith('.jpg') ? { type: 'jpeg', quality: 90 } : {}), ...opts });
  console.log('saved', path);
};

try {
  // --init file.js: runs in the page before its own scripts (to wrap or measure the GPU API, for example).
  if (args.init) await page.addInitScript({ path: resolve(args.init) });
  await page.goto(origin + url, { waitUntil: 'load' });
  // --until: what to wait for instead of window.__ready (an error screen, for example).
  await page.waitForFunction(args.until ? String(args.until) : () => window.__ready === true, null, { timeout: Number(args.timeout ?? 90000) });
  if (args.eval) {
    const r = await page.evaluate(`(async () => { ${/\breturn\b/.test(args.eval) ? args.eval : `return (${args.eval})`} })()`);
    if (r !== undefined) console.log('eval →', typeof r === 'string' ? r : JSON.stringify(r, null, 1));
  }
  if (args.wait) await sleep(Number(args.wait));
  if (args.script) await (await import(pathToFileURL(resolve(args.script)).href)).default({ page, shot, sleep, log: console.log, origin, args });
  if (args.out) await shot(args.out);
} catch (e) {
  errors++;
  console.log('[shot] failed:', e.message);
} finally {
  await browser.close();
  await server?.close();
  await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
}
if (errors) { console.log(`${errors} error(s)`); process.exitCode = 1; }
// A short rest before the next capture gets the GPU, so the desktop stays responsive.
await sleep(Number(process.env.SWASH_REST ?? 2000) * (alone ? 2 : 1));
process.exit();
