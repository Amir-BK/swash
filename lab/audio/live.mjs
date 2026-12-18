/**
 * Step script for tools/shot.mjs. Exercises the live engine the way the game uses it:
 *
 *   node tools/shot.mjs --url lab/audio/ --script lab/audio/live.mjs --out shots/audio/live.png
 */
export default async ({ page, sleep, log, shot }) => {
  const state = () => page.evaluate(() => window.lab.engine.state);
  const level = async () => {
    const m = await page.evaluate(() => window.lab.meter());
    const db = (v) => (20 * Math.log10(v + 1e-9)).toFixed(1);
    return m ? `L ${db(m.left)} R ${db(m.right)} peak ${db(m.peak)} dBFS, limiter ${db(m.limiter)} dB, ${m.rings} rings, ${m.bursts} bursts` : 'no meter';
  };
  const expect = (what, got, wanted) => { log(`${got === wanted ? 'ok  ' : 'FAIL'} ${what}: ${got}`); if (got !== wanted) throw new Error(`${what}: expected ${wanted}, got ${got}`); };

  expect('before any gesture', await state(), 'locked');
  await page.evaluate(() => { const { engine } = window.lab; engine.update({}); engine.trigger({}); });
  await page.click('#scenes button:has-text("waterline")');
  await page.waitForFunction(() => window.lab.engine.state === 'running', null, { timeout: 10000 });
  await sleep(6000);
  log('     waterline  ', await level());
  for (const name of ['boulder into water', 'step on wet sand', 'boulders knock', 'going under']) {
    await page.evaluate((n) => window.lab.fire(n), name);
    await sleep(350);
    log(`     ${name.padEnd(18)}`, await level());
  }
  await page.evaluate(() => window.lab.engine.setMuted(true));
  await sleep(500);
  expect('muted', await state(), 'suspended');
  await page.evaluate(() => window.lab.engine.setMuted(false));
  await sleep(300);
  expect('unmuted', await state(), 'running');
  await page.evaluate(() => window.lab.engine.suspend());
  expect('paused', await state(), 'suspended');
  // Pause and resume in quick succession must end up running.
  await page.evaluate(() => { const { engine } = window.lab; void engine.resume(); void engine.suspend(); void engine.resume(); });
  await sleep(500);
  expect('resumed', await state(), 'running');
  await page.evaluate(() => { const { engine } = window.lab; for (let i = 0; i < 400; i++) engine.trigger({ kind: 'rock-rock', energy: Math.random(), size: 0.1, position: { x: Math.random(), y: 0, z: -2 } }); });
  await sleep(250);
  log('     400 hits at once', await level());
  await page.evaluate(() => window.lab.play('dune'));
  await sleep(5000);
  log('     dune       ', await level());
  await page.evaluate(() => window.lab.play('dive'));
  await sleep(9000);
  log('     under water', await level());
  await page.evaluate(() => window.lab.stop());
  await sleep(5000);
  log('     5 s without frames', await level());
  if (shot) await shot('shots/audio/live.png');
  await page.evaluate(() => window.lab.engine.dispose());
  expect('disposed', await state(), 'closed');
};
