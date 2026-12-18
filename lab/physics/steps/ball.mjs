// A beach ball is thrown into the surf and left alone: draft, waves, being washed ashore.
// The camera keeps its distance to the ball unless --follow 0.
export default async ({ page, shot, log, args }) => {
  const at = JSON.parse(args.at ?? '[-5.4,1.3,-4.5]'), v = JSON.parse(args.v ?? '[0,2.6,-5.5]');
  await page.evaluate(([at, v]) => {
    lab.live = false;
    lab.look([-0.4, 2.6, -1.6], [-5.2, -0.1, -6.6], 50);
    window.id = lab.physics.spawnBall({ x: at[0], y: at[1], z: at[2] }, { x: v[0], y: v[1], z: v[2] });
    window.rows = [];
    window.t0 = lab.physics.engine.time;
    window.go = async (s) => lab.run(s, () => {
      const b = lab.physics.engine.bodies[id];
      const level = b.patch.wet > 0.02 ? b.patch.surface(b.p[0], b.p[2], lab.physics.engine.time) : b.patch.base;
      rows.push([lab.physics.engine.time - t0, b.p[0], b.p[1], b.p[2], b.speed, b.spinSpeed, level - (b.p[1] - 0.19), level, b.patch.base, b.patch.wet, b.contacts, b.asleep ? 1 : 0, b.patch.flowX, b.patch.flowZ]);
    });
  }, [at, v]);
  const n = Number(args.frames ?? 20), step = Number(args.step ?? 3), follow = args.follow !== '0';
  for (let k = 0; k < n; k++) {
    await page.evaluate(async ([s, follow]) => { await go(s); const b = lab.physics.engine.bodies[id]; lab.caption(`t = ${(lab.physics.engine.time - t0).toFixed(1)} s   x ${b.p[0].toFixed(2)}  z ${b.p[2].toFixed(2)}   ${b.speed.toFixed(2)} m/s`); if (follow) lab.look([b.p[0] + 3.4, Math.max(b.p[1], 0) + 1.9, b.p[2] + 3.6], [b.p[0], b.p[1] - 0.3, b.p[2]], 50); await lab.draw(); }, [step, follow]);
    await shot(`shots/physics/ball/${String(k).padStart(2, '0')}.jpg`);
  }
  const rows = await page.evaluate(() => rows);
  log('   t      x      y      z    speed  spin  draft  level  bed   wet  cont sleep flowX flowZ');
  for (let i = 0; i < rows.length; i += i < 60 ? 10 : 60) log(rows[i].map((v) => v.toFixed(2).padStart(6)).join(' '));
  const afloat = rows.filter((r) => r[0] > 3 && r[9] > 0.9 && r[7] - r[8] > 0.08 && r[10] === 0);
  const draft = afloat.map((r) => r[6]).sort((a, b) => a - b);
  if (draft.length) log(`afloat ${(draft.length / 60).toFixed(1)} s: draft median ${(draft[draft.length >> 1] * 1000).toFixed(1)} mm, p5 ${(draft[Math.floor(draft.length * 0.05)] * 1000).toFixed(1)}, p95 ${(draft[Math.floor(draft.length * 0.95)] * 1000).toFixed(1)} mm (Archimedes 14.7 mm)`);
};
