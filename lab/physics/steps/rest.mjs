// All loose stones of the opening layout for 40 s of surf: who moves, how far, how restless.
export default async ({ page, shot, log, args }) => {
  const seconds = Number(args.seconds ?? 40);
  const out = await page.evaluate(async (seconds) => {
    lab.live = false;
    const e = lab.physics.engine;
    const loose = e.bodies.filter((b) => !b.fixed);
    const start = loose.map((b) => [...b.p]);
    const rec = loose.map(() => ({ path: 0, top: 0, awake: 0, jitter: 0 }));
    const last = loose.map((b) => [...b.p]);
    let cpu = [];
    const why = {};
    let wakes = loose.map((b) => b.wakes);
    await lab.run(seconds, (t) => {
      loose.forEach((b, i) => { if (b.wakes !== wakes[i]) { wakes[i] = b.wakes; (why[b.id] ??= {})[b.woken] = (why[b.id][b.woken] ?? 0) + 1; } });
      cpu.push(lab.physics.cpu);
      loose.forEach((b, i) => {
        const d = Math.hypot(b.p[0] - last[i][0], b.p[1] - last[i][1], b.p[2] - last[i][2]);
        rec[i].path += d; rec[i].top = Math.max(rec[i].top, b.speed); if (!b.asleep) rec[i].awake++;
        for (let k = 0; k < 3; k++) last[i][k] = b.p[k];
      });
    });
    cpu = cpu.slice(5).sort((a, b) => a - b);
    const rows = loose.map((b, i) => ({
      id: b.id, r: +b.shape.meanRadius.toFixed(3), m: +b.mass.toFixed(1), x: +start[i][0].toFixed(2), z: +start[i][2].toFixed(2), y: +start[i][1].toFixed(3),
      moved: +Math.hypot(b.p[0] - start[i][0], b.p[2] - start[i][2]).toFixed(3), dy: +(b.p[1] - start[i][1]).toFixed(3), path: +rec[i].path.toFixed(3), top: +rec[i].top.toFixed(2),
      awake: +(rec[i].awake / (seconds * 60)).toFixed(2), sink: +((b.patch.free(b.p[0], b.p[2]) - b.p[1] - b.lowest()) * 100).toFixed(1), wakes: JSON.stringify(why[b.id] ?? {}).replace(/["{}]/g, ''), sub: +(b.submerged / b.shape.volume).toFixed(2),
    }));
    return { rows, cpu: { min: cpu[0], median: cpu[cpu.length >> 1], p95: cpu[Math.floor(cpu.length * 0.95)], max: cpu[cpu.length - 1] }, impacts: lab.impacts.length, latency: e.latency };
  }, seconds);
  out.rows.sort((a, b) => a.r - b.r);
  log('id    r     m      x      z      y     moved  dy     path  top  awake sink wakes sub');
  for (const r of out.rows) log([r.id, r.r, r.m, r.x, r.z, r.y, r.moved, r.dy, r.path, r.top, r.awake, r.sink, r.wakes, r.sub].map((v) => String(v).padStart(6)).join(' '));
  log(JSON.stringify({ cpu: out.cpu, impacts: out.impacts, latency: out.latency }));
  await page.evaluate(() => lab.draw());
  await shot('shots/physics/rest_after.png');
};
