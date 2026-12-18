// First look at the scene from a few places.
export default async ({ page, shot, log }) => {
  await page.evaluate(() => { lab.live = false; });
  const cams = { wide: [[-3.2, 1.7, 1.6], [1.2, -0.2, -3.6], 50], near: [[-1.2, 0.7, -0.8], [0.2, 0, -2.8], 45], top: [[0, 6, 0.5], [0, 0, -3], 45] };
  for (const [name, c] of Object.entries(cams)) {
    await page.evaluate(async (c) => { lab.look(...c); await lab.run(0.1); await lab.draw(); }, c);
    await shot(`shots/physics/look_${name}.png`);
  }
  log(await page.evaluate(() => JSON.stringify({ awake: lab.physics.activeCount, count: lab.physics.bodyCount, cpu: lab.physics.cpu, latency: lab.physics.engine.latency, ms: Object.fromEntries(lab.profiler.ms) })));
};
