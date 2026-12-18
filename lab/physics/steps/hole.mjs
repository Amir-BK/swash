// A stone lies on damp sand; a hole is dug right next to it until the stone loses its footing and tips in.
export default async ({ page, shot, log }) => {
  const info = await page.evaluate(async () => {
    lab.live = false;
    const x0 = -8, z0 = 2.2;
    const ground = await lab.ground(x0, z0);
    window.id = lab.add({ x: x0, y: ground + 0.16, z: z0, r: 0.12, seed: 1, yaw: 30 });
    lab.look([x0 - 0.9, ground + 0.95, z0 + 1.25], [x0 + 0.2, ground - 0.1, z0], 42);
    await lab.run(2);
    const b = lab.physics.bodyState(id);
    window.hole = { x0, z0, ground, start: b.position, q: [...lab.physics.engine.bodies[id].q], t0: lab.physics.engine.time };
    return { ground, mass: b.mass, sink: b.sink, asleep: b.asleep };
  });
  log(`stone ${info.mass.toFixed(1)} kg on sand at ${info.ground.toFixed(3)} m: sink ${(info.sink * 100).toFixed(1)} cm, asleep ${info.asleep}`);
  await page.evaluate(async () => { lab.caption('before'); await lab.draw(); });
  await shot('shots/physics/hole/0.jpg');
  // The hole: 0.56 m wide, its rim under the stone's centre, deepening by about 0.2 m per second.
  for (let k = 1; k <= 5; k++) {
    const row = await page.evaluate(async (k) => {
      lab.dig(hole.x0 + 0.28, hole.z0, 0.28, 0.0035);
      await lab.run(k < 5 ? 0.5 : 0.01);
      lab.dig(0, 0, 0, 0);
      if (k === 5) await lab.run(3);
      const e = lab.physics.engine, b = e.bodies[id], s = lab.physics.bodyState(id);
      const q = hole.q, d = Math.abs(q[0] * b.q[0] + q[1] * b.q[1] + q[2] * b.q[2] + q[3] * b.q[3]);
      const turned = (2 * Math.acos(Math.min(1, d)) * 180) / Math.PI;
      const floor = await lab.ground(hole.x0 + 0.28, hole.z0);
      lab.caption(`t = ${(e.time - hole.t0).toFixed(1)} s   hole ${((hole.ground - floor) * 100).toFixed(0)} cm deep   stone moved ${(Math.hypot(s.position.x - hole.start.x, s.position.z - hole.start.z) * 100).toFixed(0)} cm, turned ${turned.toFixed(0)}°`);
      await lab.draw();
      const under = await lab.ground(s.position.x, s.position.z);
      return { t: e.time - hole.t0, depth: hole.ground - floor, dx: s.position.x - hole.start.x, dy: s.position.y - hole.start.y, turned, asleep: s.asleep, speed: Math.hypot(s.velocity.x, s.velocity.y, s.velocity.z), gap: s.position.y + b.lowest() - under };
    }, k);
    log(`t ${row.t.toFixed(1)} s: hole ${(row.depth * 100).toFixed(1)} cm, stone dx ${(row.dx * 100).toFixed(1)} cm dy ${(row.dy * 100).toFixed(1)} cm, turned ${row.turned.toFixed(0)} deg, speed ${row.speed.toFixed(3)}, asleep ${row.asleep}, lowest point ${(row.gap * 100).toFixed(1)} cm above the sand below the centre`);
    await shot(`shots/physics/hole/${k}.jpg`);
  }
};
