/**
 * Step script for tools/shot.mjs. Wires the engine into the running game the way
 * docs/notes/audio.md proposes for src/main.ts, then listens at a few places and
 * checks pause, mute and shutdown:
 *
 *   node tools/shot.mjs --url "/?quality=medium" --size 1280x720 --script lab/audio/app.mjs --out shots/audio/app.png
 *
 * Volume 1 here, so the levels compare with sense.mjs and the targets in docs/notes/audio.md.
 */
const PLACES = [
  { name: 'edge', at: [-4, 1.7, -2], look: [3, 0, -8], seconds: 8 },
  { name: 'dune', at: [1, 3, 9.5], look: [0, 0, -10], seconds: 8 },
  { name: 'water', at: [-4, 1, -6], look: [-4, 0, -14], seconds: 6 },
  { name: 'under', at: [-4, -0.9, -16], look: [-4, -1, -24], seconds: 6 },
];

export default async ({ page, sleep, log, shot }) => {
  const setup = await page.evaluate(async (places) => {
    const { app } = window.swash;
    const [{ AudioEngine }, { AudioBridge, ShoreMap }, { downloadFloats }] = await Promise.all([
      import('/src/audio/engine.ts'), import('/src/audio/bridge.ts'), import('/src/gpu/download.ts'),
    ]);
    const audio = new AudioEngine({ volume: 1 });
    const bridge = new AudioBridge(audio);
    const origin = app.world.sand.origin;
    const start = performance.now();
    bridge.shore = new ShoreMap(await downloadFloats(app.gpu.device, origin, 2), origin.width);
    const ms = performance.now() - start;
    const camera = app.view.camera;
    const forward = camera.position.clone();
    const state = { place: null, meters: [], frames: 0, cost: 0 };
    audio.setMetering(true);
    audio.onmeter = (m) => state.meters.push(m);
    const look = app.onFrame;
    app.onFrame = (dt) => {
      if (state.place) { camera.position.set(...state.place.at); camera.lookAt(...state.place.look); } else look?.(dt);
      const t = performance.now();
      bridge.update({
        dt, position: camera.position, forward: camera.getWorldDirection(forward), sectors: app.surf.sectors,
        swellHeight: app.settings.get('swellHeight'), wind: app.settings.get('wind'), seaLevel: app.world.water.seaLevel, paused: app.paused,
      });
      state.cost += performance.now() - t;
      state.frames++;
    };
    addEventListener('keydown', () => void audio.unlock(), { once: true });
    window.__audio = { audio, state, look };
    const shore = places.map((p) => `${p.name} ${bridge.shore.at(p.at[0], p.at[2], app.world.water.seaLevel).toFixed(1)} m`).join(', ');
    return { ms, width: origin.width, shore, state: audio.state };
  }, PLACES);
  log(`shore map from ${setup.width} texels in ${setup.ms.toFixed(0)} ms: ${setup.shore}`);
  log(`${setup.state === 'locked' ? 'ok  ' : 'FAIL'} before any gesture: ${setup.state}`);

  await page.keyboard.press('KeyU');
  await page.waitForFunction(() => window.__audio.audio.state === 'running', null, { timeout: 10000 });
  log('ok   first key press: running');

  for (const place of PLACES) {
    await page.evaluate((p) => { window.__audio.state.place = p; }, place);
    await sleep(1500);
    await page.evaluate(() => { window.__audio.state.meters.length = 0; });
    await sleep(place.seconds * 1000);
    const m = await page.evaluate(() => {
      const list = window.__audio.state.meters;
      const power = list.reduce((a, v) => a + (v.left ** 2 + v.right ** 2) / 2, 0) / Math.max(1, list.length);
      const lr = list.reduce((a, v) => a + v.left ** 2, 0) / Math.max(1e-20, list.reduce((a, v) => a + v.right ** 2, 0));
      const levels = list.map((v) => 10 * Math.log10((v.left ** 2 + v.right ** 2) / 2 + 1e-12)).sort((a, b) => a - b);
      const at = (q) => levels[Math.floor(q * (levels.length - 1))];
      return {
        n: list.length, rms: 10 * Math.log10(power + 1e-12), quiet: at(0.1), loud: at(0.9), lr: 10 * Math.log10(lr),
        peak: 20 * Math.log10(Math.max(...list.map((v) => v.peak)) + 1e-9), limiter: 20 * Math.log10(Math.min(...list.map((v) => v.limiter))),
        rings: Math.max(...list.map((v) => v.rings)),
      };
    });
    log(`     ${place.name.padEnd(6)} rms ${m.rms.toFixed(1)} dBFS, 0.1 s level 10 % ${m.quiet.toFixed(1)} 90 % ${m.loud.toFixed(1)}, peak ${m.peak.toFixed(1)}, left-right ${m.lr.toFixed(1)} dB, limiter ${m.limiter.toFixed(1)} dB, up to ${m.rings} rings (${m.n} readings)`);
  }
  await shot('shots/audio/app-under.png');

  const expect = async (what, change, wanted) => {
    await page.evaluate(change);
    await sleep(500);
    const got = await page.evaluate(() => window.__audio.audio.state);
    log(`${got === wanted ? 'ok  ' : 'FAIL'} ${what}: ${got}`);
    if (got !== wanted) throw new Error(`${what}: expected ${wanted}, got ${got}`);
  };
  await expect('game paused', () => { window.swash.app.paused = true; }, 'suspended');
  await expect('game resumed', () => { window.swash.app.paused = false; }, 'running');
  await expect('sound setting off', () => { window.__audio.audio.setMuted(true); }, 'suspended');
  await expect('sound setting on', () => { window.__audio.audio.setMuted(false); }, 'running');
  const cost = await page.evaluate(() => { const s = window.__audio.state; return { frames: s.frames, ms: s.cost / s.frames }; });
  log(`     bridge and engine.update on the main thread: ${(cost.ms * 1000).toFixed(0)} us per frame over ${cost.frames} frames`);
  await expect('disposed', async () => {
    const { audio, look } = window.__audio;
    window.swash.app.onFrame = look;
    await audio.dispose();
  }, 'closed');
};
