// GPU time per pass in milliseconds, minimum and median, because other programs share the GPU.
// node tools/shot.mjs --url "lab/underwater/" --size 2560x1440 --script lab/underwater/timing.mjs --frames 240
export default async ({ page, log, args }) => {
  const frames = Number(args.frames ?? 240);
  const show = (name, report) => {
    const rows = Object.entries(report).filter(([k]) => k.startsWith('under.'));
    const sum = (key) => rows.reduce((a, [, v]) => a + v[key], 0).toFixed(3);
    log(`${name}: under.* min ${sum('min')} median ${sum('median')} | ${rows.map(([k, v]) => `${k.slice(6)} ${v.min}/${v.median}`).join(', ')}`);
  };
  const only = args.cases ? String(args.cases).split(',') : null;
  const cases = {
    diver: () => lab.preset('diver'),
    up: () => lab.preset('up'),
    split: () => lab.preset('split'),
    above: async () => { lab.set({ x: 0.4, y: 1.5, z: -20.2, yaw: -6, pitch: -10 }); await lab.run(8, 1 / 60); },
  };
  for (const [name, go] of Object.entries(cases)) {
    if (only && !only.includes(name)) continue;
    await page.evaluate(`(${go})()`);
    if (name === 'split') {
      show(name, await page.evaluate(async (n) => {
        lab.record(true);
        for (let i = 0; i < n; i++) { lab.set({ y: lab.under.state.level + 0.004 }); await lab.run(1 / 60); }
        return lab.record(false);
      }, frames));
    } else show(name, await page.evaluate((n) => lab.timing(n), frames));
    log('  state', JSON.stringify(await page.evaluate(() => ({ ...lab.state(), lens: lab.under.lens.wet }))));
  }
  if (!only || only.includes('surfacing')) {
    await page.evaluate(() => lab.start('surfacing'));
    show('surfacing 0.6 to 1.6 s', await page.evaluate(async () => { await lab.play(0.62); lab.record(true); await lab.play(1); return lab.record(false); }));
  }
};
