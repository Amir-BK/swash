// GPU and CPU cost: node tools/shot.mjs --url "lab/ocean/?size=256&cascades=3" --script lab/ocean/steps/cost.mjs
import { VIEWS } from './views.mjs';
const f = (x) => x.toFixed(3);
export default async ({ page, log }) => {
  const t = await page.evaluate(() => lab.timing(300));
  log(`waves ${t.size} x ${t.cascades}: median ${f(t.median)} ms, fastest ${f(t.fastest)}, p95 ${f(t.p95)}`);
  for (const view of ['eye', 'high']) {
    const s = await page.evaluate(async (v) => { lab.set(v); return await lab.shading(150); }, VIEWS[view]);
    log(`shading ${s.width}x${s.height} ${view}: library ${f(s.library.median)} ms, sky only ${f(s.empty.median)} ms`);
  }
  log(`setWind: ${f(await page.evaluate(() => lab.windCost()))} ms CPU`);
};
