// Twenty-four stones dropped onto one spot of dry sand: they tumble, lean on each other and stand still.
export default async ({ page, shot, log }) => {
  const info = await page.evaluate(async () => {
    lab.live = false;
    const x0 = -6, z0 = 3;
    const ground = await lab.ground(x0, z0);
    let s = 11;
    const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
    window.ids = [];
    for (let i = 0; i < 24; i++) {
      const r = 0.05 + 0.07 * rnd();
      ids.push(lab.add({ x: x0 + (rnd() - 0.5) * 0.3, y: ground + 0.3 + i * 0.17, z: z0 + (rnd() - 0.5) * 0.3, r, seed: i + 3, yaw: rnd() * 360, tilt: [rnd() * 50 - 25, rnd() * 50 - 25] }));
    }
    lab.look([x0 - 1.5, ground + 0.75, z0 + 1.3], [x0, ground + 0.2, z0], 40);
    window.pile = { x0, z0, ground, t0: lab.physics.engine.time };
    return { ground, mass: ids.reduce((m, id) => m + lab.physics.bodyState(id).mass, 0) };
  });
  log('ground', info.ground.toFixed(3), 'total mass', info.mass.toFixed(1), 'kg');
  const marks = [0.5, 1.2, 2.5, 6];
  let done = 0;
  for (const [k, t] of marks.entries()) {
    const row = await page.evaluate(async (s) => {
      await lab.run(s);
      const e = lab.physics.engine;
      const st = ids.map((id) => lab.physics.bodyState(id));
      const awake = st.filter((b) => !b.asleep).length;
      const fastest = Math.max(...st.map((b) => Math.hypot(b.velocity.x, b.velocity.y, b.velocity.z)));
      lab.caption(`t = ${(e.time - pile.t0).toFixed(1)} s   awake ${awake} of ${ids.length}`);
      await lab.draw();
      return { t: e.time - pile.t0, awake, fastest };
    }, t - done);
    done = t;
    log(`t ${row.t.toFixed(2)} s: awake ${row.awake}, fastest ${row.fastest.toFixed(3)} m/s`);
    await shot(`shots/physics/pile/${k}.jpg`);
  }
  // Ten more seconds: does anything creep?
  const end = await page.evaluate(async () => {
    const before = ids.map((id) => lab.physics.bodyState(id).position);
    let woken = 0;
    const e = lab.physics.engine;
    const wakes = ids.map((id) => e.bodies[id].wakes);
    await lab.run(10);
    ids.forEach((id, i) => { if (e.bodies[id].wakes !== wakes[i]) woken++; });
    const st = ids.map((id) => lab.physics.bodyState(id));
    const moved = Math.max(...st.map((b, i) => Math.hypot(b.position.x - before[i].x, b.position.y - before[i].y, b.position.z - before[i].z)));
    const top = Math.max(...st.map((b) => b.position.y)) - pile.ground;
    const spread = Math.max(...st.map((b) => Math.hypot(b.position.x - pile.x0, b.position.z - pile.z0)));
    return { moved, top, spread, woken, asleep: st.filter((b) => b.asleep).length, cpu: lab.physics.cpu };
  });
  log(`after 10 s more: ${end.asleep} of 24 asleep, largest displacement ${(end.moved * 1000).toFixed(2)} mm, woken ${end.woken}, highest centre ${end.top.toFixed(3)} m over the sand, spread ${end.spread.toFixed(2)} m`);

  // A built pile: four layers of 11 cm stones, each layer set down on the one below.
  const built = await page.evaluate(async () => {
    const x0 = -3, z0 = 4.5;
    const ground = await lab.ground(x0, z0);
    window.layers = [];
    for (let k = 0; k < 4; k++) for (let i = 0; i < 4 - k; i++) for (let j = 0; j < 4 - k; j++) {
      layers.push(lab.add({ x: x0 + (i - (3 - k) / 2) * 0.26, y: ground + 0.12 + k * 0.22, z: z0 + (j - (3 - k) / 2) * 0.26, r: 0.11, seed: i * 7 + j * 3 + k, yaw: (i * 37 + j * 53 + k * 11) % 360 }));
    }
    lab.look([x0 - 1.4, ground + 0.8, z0 + 1.2], [x0, ground + 0.2, z0], 40);
    const e = lab.physics.engine;
    let slept = -1;
    await lab.run(8, (t) => { if (slept < 0 && t > 0.3 && layers.every((id) => e.bodies[id].asleep)) slept = t; });
    const from = layers.map((id) => [...e.bodies[id].p]);
    await lab.run(5);
    const moved = Math.max(...layers.map((id, i) => Math.hypot(e.bodies[id].p[0] - from[i][0], e.bodies[id].p[1] - from[i][1], e.bodies[id].p[2] - from[i][2])));
    const top = Math.max(...layers.map((id) => e.bodies[id].p[1])) - ground;
    lab.caption(`30 stones set down in four layers: all asleep after ${slept.toFixed(2)} s, then nothing moved more than ${(moved * 1000).toFixed(2)} mm in 5 s   top ${(top * 100).toFixed(0)} cm over the sand`);
    await lab.draw();
    return { slept, moved, top, awake: layers.filter((id) => !e.bodies[id].asleep).length };
  });
  log(`built pile: all asleep after ${built.slept.toFixed(2)} s, highest centre ${built.top.toFixed(3)} m over the sand, moved ${(built.moved * 1000).toFixed(3)} mm in 5 s, awake ${built.awake}`);
  await shot('shots/physics/pile/built.jpg');
};
