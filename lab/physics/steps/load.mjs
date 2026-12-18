// CPU time of the physics per frame in the browser: 60 stones with 15 kept moving, then 150 with 30.
// Run on ?scene=empty so that only these bodies exist. Timer resolution in the page is 0.1 ms.
export default async ({ page, log }) => {
  for (const [count, active] of [[60, 15], [150, 30]]) {
    const r = await page.evaluate(async ([count, active]) => {
      lab.live = false;
      const ids = [];
      for (let i = 0; i < count; i++) {
        const x = -12 + (i % 15) * 0.8, z = 2 + Math.floor(i / 15) * 0.8 + (count > 60 ? 9 : 0);
        ids.push(lab.add({ x, y: (await lab.ground(x, z)) + 0.25, z, r: 0.05 + 0.1 * ((i * 37) % 10) / 10, seed: i }));
      }
      await lab.run(3);
      const e = lab.physics.engine;
      const times = [];
      let awake = 0;
      await lab.run(4, (t, k) => {
        for (let i = 0; i < active; i++) {
          const b = e.bodies[ids[(i * 4) % count]];
          e.wake(b);
          if (k % 60 === 0) { b.v[0] += 1.5; b.v[1] += 1.2; }
        }
        if (k > 0) times.push(lab.physics.cpu);
        awake = Math.max(awake, lab.physics.activeCount);
      });
      times.sort((a, b) => a - b);
      for (const id of ids) lab.physics.removeBody(id);
      return { min: times[0], median: times[times.length >> 1], p95: times[Math.floor(times.length * 0.95)], max: times[times.length - 1], awake, bodies: lab.physics.bodyCount };
    }, [count, active]);
    log(`${count} bodies, ${active} kept moving (awake at most ${r.awake}): CPU per frame min ${r.min.toFixed(2)} median ${r.median.toFixed(2)} p95 ${r.p95.toFixed(2)} max ${r.max.toFixed(2)} ms`);
  }
  log(JSON.stringify({ ms: Object.fromEntries(await page.evaluate(() => [...lab.profiler.ms].map(([k, v]) => [k, +v.toFixed(4)]))), latency: await page.evaluate(() => lab.physics.engine.latency) }));
};
