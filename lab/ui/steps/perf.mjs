/**
 * What the interface costs while the scene runs.
 *
 *   node tools/shot.mjs --url lab/ui/ --size 1280x720 --uncapped --script lab/ui/steps/perf.mjs [--rounds 4] [--frames 90] [--ballast 1500]
 *
 * A: style and layout work of the closed interface over 3 s, while the lab draws every frame, sends
 *    timings every frame, the brightness six times a second and a new time of day every frame.
 * B: frame interval over the animated canvas, made GPU bound with ballast, for each state of the
 *    interface. States take turns within every round, so a busy moment of the machine hits all alike.
 *    Without --uncapped the interval only shows the refresh rate.
 * Runs well under a minute.
 */
export default async ({ page, log, args }) => {
  const rounds = Number(args.rounds ?? 3);
  const frames = Number(args.frames ?? 80);
  const ballast = Number(args.ballast ?? 1500);
  const evaluate = (code, arg) => page.evaluate(code, arg);
  const settle = (ms) => page.waitForTimeout(ms);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));

  await evaluate(() => { window.lab.stage.animate = true; });
  await page.mouse.move(80, 640);
  await settle(2200);

  // ------------------------------------------------------------------ A: work while closed
  const closed = async (label, stats) => {
    await evaluate((on) => { window.lab.settings.set('stats', on); }, stats);
    await settle(400);
    const before = await metrics();
    const count = await evaluate(async () => {
      const { settings } = window.lab;
      const t0 = performance.now();
      let n = 0;
      while (performance.now() - t0 < 3000) {
        settings.set('time', 6 + ((performance.now() - t0) / 3000) * 12);
        await new Promise((done) => requestAnimationFrame(done));
        n++;
      }
      return n;
    });
    const after = await metrics();
    const d = (key) => after[key] - before[key];
    log(`A ${label.padEnd(30)} ${count} frames: layouts ${d('LayoutCount')}, style recalcs ${d('RecalcStyleCount')}, layout ${(d('LayoutDuration') * 1000).toFixed(1)} ms, style ${(d('RecalcStyleDuration') * 1000).toFixed(1)} ms, script ${(d('ScriptDuration') * 1000).toFixed(0)} ms`);
  };
  await closed('closed', false);
  await closed('closed, timings chip shown', true);
  await evaluate(() => window.lab.settings.set('stats', false));
  await evaluate(() => window.lab.ui.open('light'));
  await settle(800);
  await closed('panel open (for comparison)', false);
  await evaluate(() => window.lab.ui.close());
  await evaluate(() => window.lab.settings.set('time', 17.5));
  await settle(800);

  // ------------------------------------------------------------------ B: frame interval per state
  await evaluate((load) => { window.lab.stage.ballast = load; }, ballast);
  const slider = async () => {
    const box = await page.locator('.sw-rows:not([hidden]) .sw-row', { has: page.locator('.sw-label', { hasText: /^Dunst$|^Haze$/ }) }).first().boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const STATES = {
    rest: { enter: () => page.mouse.move(80, 640) },
    hidden: { enter: () => evaluate(() => window.lab.ui.setHidden(true)), leave: () => evaluate(() => window.lab.ui.setHidden(false)) },
    awake: { enter: () => page.mouse.move(1160, 90), leave: () => page.mouse.move(80, 640) },
    panel: { enter: () => evaluate(() => window.lab.ui.open('light')), leave: () => evaluate(() => window.lab.ui.close()) },
    scrub: {
      enter: async () => { await evaluate(() => window.lab.ui.open('light')); await settle(700); const at = await slider(); await page.mouse.move(at.x, at.y); await page.mouse.down(); await page.mouse.move(at.x + 2, at.y); },
      leave: async () => { await page.mouse.up(); await evaluate(() => window.lab.ui.close()); await page.mouse.move(80, 640); },
    },
    help: { enter: () => evaluate(() => window.lab.ui.openHelp()), leave: () => evaluate(() => window.lab.ui.close()) },
    ring: { enter: () => evaluate(() => window.lab.openRing(640, 360)), leave: () => evaluate(() => window.lab.ui.toolRing.close()) },
  };
  // At most 0.8 s per measurement, so a busy machine cannot stretch the run.
  const measure = () => evaluate(async (n) => {
    const out = [];
    let last = performance.now();
    const t0 = last;
    for (let i = 0; i < n + 6 && performance.now() - t0 < 800; i++) {
      await new Promise((done) => requestAnimationFrame(done));
      const now = performance.now();
      if (i >= 6) out.push(now - last);
      last = now;
    }
    return out.reduce((a, b) => a + b, 0) / out.length;
  }, frames);

  const results = Object.fromEntries(Object.keys(STATES).map((name) => [name, []]));
  const t0 = Date.now();
  let done = 0;
  for (let round = 0; round < rounds && Date.now() - t0 < 36000; round++, done++) {
    for (const [name, state] of Object.entries(STATES)) {
      await state.enter();
      await settle(name === 'scrub' ? 300 : 550);
      if (name === 'rest') {
        await page.waitForFunction(() => !document.querySelector('.sw-dock').classList.contains('sw-dock--awake'), null, { timeout: 4000 }).catch(() => null);
        if (await evaluate(() => document.querySelector('.sw-dock').classList.contains('sw-dock--awake'))) log('B the button was still awake at rest');
      }
      results[name].push(await measure());
      await state.leave?.();
      await settle(100);
    }
  }
  await evaluate(() => { window.lab.stage.ballast = 0; window.lab.stage.animate = false; });
  const sorted = (list) => [...list].sort((a, b) => a - b);
  const median = (list) => { const s = sorted(list); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
  const base = { min: Math.min(...results.hidden), median: median(results.hidden) };
  log(`B ballast ${ballast}, ${done} rounds of up to ${frames} frames per state, ${((Date.now() - t0) / 1000).toFixed(0)} s; mean frame interval in ms, min / median over rounds, difference to hidden`);
  for (const [name, list] of Object.entries(results)) {
    const min = Math.min(...list);
    const mid = median(list);
    log(`B ${name.padEnd(7)} ${min.toFixed(3)} / ${mid.toFixed(3)}   ${name === 'hidden' ? '' : `${(min - base.min >= 0 ? '+' : '')}${(min - base.min).toFixed(3)} / ${(mid - base.median >= 0 ? '+' : '')}${(mid - base.median).toFixed(3)}`}   [${list.map((v) => v.toFixed(2)).join(' ')}]`);
  }
};
