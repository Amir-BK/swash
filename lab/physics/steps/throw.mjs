// A 12 kg stone is thrown into knee-deep water: arc, splash, sinking, rest.
export default async ({ page, shot, log, args }) => {
  const r = Number(args.r ?? 0.1), speed = Number(args.v ?? 5);
  const rows = await page.evaluate(async ({ r, speed }) => {
    lab.live = false;
    window.id = lab.add({ x: -5.6, y: 1.4, z: -3.2, r, seed: 2, velocity: { x: 0, y: speed * 0.45, z: -speed * 0.9 }, spin: { x: -5, y: 1, z: 0 } });
    lab.look([-2.6, 1.15, -5.2], [-5.6, 0.05, -6.6], 42);
    window.rows = [];
    window.t0 = lab.physics.engine.time;
    window.go = async (s) => lab.run(s, () => { const b = lab.physics.engine.bodies[id]; rows.push([lab.physics.engine.time - t0, b.p[0], b.p[1], b.p[2], b.speed, b.submerged / b.shape.volume, b.patch.surface(b.p[0], b.p[2], lab.physics.engine.time), b.patch.base, b.asleep ? 1 : 0]); });
    return lab.physics.bodyState(id);
  }, { r, speed });
  log('mass', rows.mass.toFixed(1), 'kg');
  const n = Number(args.frames ?? 18);
  for (let k = 0; k < n; k++) {
    const t = await page.evaluate(async ([k, step]) => { await go(step); lab.caption(`t = ${(lab.physics.engine.time - t0).toFixed(2)} s   speed ${lab.physics.engine.bodies[id].speed.toFixed(2)} m/s`); await lab.draw(); return lab.physics.engine.time - t0; }, [k, k === 0 ? 0.55 : k < 12 ? 0.067 : 0.25]);
    await shot(`shots/physics/throw/${String(k).padStart(2, '0')}.jpg`);
    void t;
  }
  await page.evaluate(() => go(3));
  const out = await page.evaluate(() => ({ rows, impacts: lab.impacts.filter((i) => i.body === id), splashes: lab.splashes.filter((s) => s.time > t0) }));
  for (let i = 0; i < out.rows.length; i += i < 100 ? 4 : 20) log(out.rows[i].map((v) => v.toFixed(3).padStart(7)).join(' '));
  log(out.rows.at(-1).map((v) => v.toFixed(3).padStart(7)).join(' '));
  for (const i of out.impacts) log(`impact ${i.kind} t ${(i.time).toFixed(2)} energy ${i.energy.toFixed(2)} speed ${i.speed.toFixed(2)} size ${i.size.toFixed(2)} wet ${i.wetness.toFixed(2)}`);
  log(JSON.stringify(out.splashes));
};
