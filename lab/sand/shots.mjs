// Step script: node tools/shot.mjs --url lab/sand/ --size 1920x1080 --script lab/sand/shots.mjs
// Environment: VIEWS=standing,film (default: all presets), SET='{"gloss":0.5}', SUFFIX=-a
export default async ({ page, shot, log }) => {
  const all = await page.evaluate(() => window.lab.views);
  const views = process.env.VIEWS ? process.env.VIEWS.split(',') : all;
  const change = JSON.parse(process.env.SET ?? '{}');
  for (const name of views) {
    await page.evaluate(([n, c]) => window.lab.show(n, c), [name, change]);
    await shot(`shots/sand/${name}${process.env.SUFFIX ?? ''}.png`);
  }
  log(`${views.length} views`);
};
