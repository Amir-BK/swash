// Fine trace of a floating ball, to find out what throws it up.
export default async ({ page, log, args }) => {
  const at = JSON.parse(args.at ?? '[-4.6,0.3,-6.1]');
  const rows = await page.evaluate(async ([at, seconds, impulses]) => {
    lab.live = false;
    const e = lab.physics.engine;
    const id = lab.physics.spawnBall({ x: at[0], y: at[1], z: at[2] }, { x: 0, y: 0, z: 0 });
    if (!impulses) lab.world.water.addImpulse = () => {};
    const rows = [];
    await lab.run(seconds, () => {
      const b = e.bodies[id];
      const last = [];
      rows.push({ t: e.time, x: b.p[0], y: b.p[1], z: b.p[2], vy: b.v[1], level: b.patch.surface(b.p[0], b.p[2], e.time), gx: b.patch.waterX, gz: b.patch.waterZ, rise: b.patch.waterRise, wet: b.patch.wet, pairs: b.pairs, part: b.submerged / b.shape.volume, age: e.time - b.patch.time, foam: b.patch.foam, imp: lab.physics.events.impulses.map((i) => [i.lift ?? 0, i.radial ?? 0, i.pushX ?? 0, i.pushZ ?? 0, i.foam ?? 0].map((v) => +v.toFixed(3))), lift: b.lift[1], drag: b.drag[1] });
    });
    return rows;
  }, [at, Number(args.seconds ?? 12), args.impulses !== '0']);
  const jumps = rows.filter((r) => r.y - 0.19 - r.level > 0.02);
  log('frames', rows.length, 'above the water by more than 2 cm:', jumps.length);
  const shown = new Set();
  for (const j of jumps.slice(0, 400)) { const i = rows.indexOf(j); for (let k = i - 6; k < i + 2; k++) shown.add(k); }
  let n = 0;
  for (const i of [...shown].sort((a, b) => a - b)) { const r = rows[i]; if (!r || n++ > Number(args.max ?? 70)) continue; log(`${i} t ${r.t.toFixed(3)} x ${r.x.toFixed(2)} z ${r.z.toFixed(2)} gap ${(1000 * (r.y - 0.19 - r.level)).toFixed(0)} vy ${r.vy.toFixed(2)} level ${r.level.toFixed(3)} g ${r.gx.toFixed(2)} ${r.gz.toFixed(2)} rise ${r.rise.toFixed(2)} wet ${r.wet.toFixed(2)} pairs ${r.pairs} part ${(100 * r.part).toFixed(2)} lift ${r.lift.toFixed(1)} drag ${r.drag.toFixed(1)} ${JSON.stringify(r.imp)}`); }
  const foam = rows.map((r) => r.foam);
  log('foam around the ball: mean', (foam.reduce((a, b) => a + b, 0) / foam.length).toFixed(3), 'last', foam.at(-1).toFixed(3), 'impulse frames', rows.filter((r) => r.imp.length).length);
};
