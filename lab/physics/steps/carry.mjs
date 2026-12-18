// Step response of the hands for 1, 10 and 40 kg on the real beach: lift to 1.2 m, then 0.5 m sideways.
// Prints JSON lines "curve" for plotting, and takes a picture of a held 10 kg stone above its print.
export default async ({ page, shot, log }) => {
  const curves = [];
  for (const [i, mass] of [1, 10, 40].entries()) {
    const c = await page.evaluate(async ({ i, mass }) => {
      lab.live = false;
      const x0 = -9 + i * 1.5, z0 = 3;
      const ground = await lab.ground(x0, z0);
      const r = Math.cbrt((3 * mass) / (4 * Math.PI * 2650));
      const id = lab.add({ x: x0, y: ground + r + 0.02, z: z0, r, seed: 2, mass });
      await lab.run(1.5);
      const b = lab.physics.engine.bodies[id];
      const grip = { x: b.p[0], y: b.p[1] + r * 0.6, z: b.p[2] };
      if (!lab.physics.grab(id, grip)) return null;
      const t = [], x = [], y = [];
      let k = 0;
      await lab.run(1.2, () => { lab.physics.hold({ x: grip.x, y: 1.2 + ground, z: grip.z }, 0, 0); t.push(k++ / 60); x.push(b.p[0] - grip.x); y.push(b.p[1] - (grip.y - r * 0.6)); });
      await lab.run(1.5, () => { lab.physics.hold({ x: grip.x + 0.5, y: 1.2 + ground, z: grip.z }, 0, 0); t.push(k++ / 60); x.push(b.p[0] - grip.x); y.push(b.p[1] - (grip.y - r * 0.6)); });
      lab.physics.release({ x: 0, y: 0, z: 0 });
      await lab.run(1.5);
      return { mass: b.mass, lift: 1.2 + ground - grip.y, t, x, y };
    }, { i, mass });
    if (!c) { log('could not grab', mass); continue; }
    curves.push(c);
    log('curve ' + JSON.stringify({ mass: c.mass, lift: c.lift, t: c.t.map((v) => +v.toFixed(4)), x: c.x.map((v) => +v.toFixed(4)), y: c.y.map((v) => +v.toFixed(4)) }));
  }
  // A 10 kg stone held 1.6 m ahead and 0.2 m above the sand, over the print it was taken from.
  await page.evaluate(async () => {
    const x0 = -3, z0 = 3.4;
    const ground = await lab.ground(x0, z0);
    const r = Math.cbrt((3 * 10) / (4 * Math.PI * 2650));
    const id = lab.add({ x: x0, y: ground + r + 0.02, z: z0, r, seed: 4, mass: 10 });
    await lab.run(2);
    const b = lab.physics.engine.bodies[id];
    lab.physics.grab(id, { x: b.p[0], y: b.p[1] + 0.6 * r, z: b.p[2] });
    const eye = [x0 - 0.35, ground + 1.55, z0 + 1.6];
    await lab.run(1.5, () => lab.physics.hold({ x: x0 - 0.1, y: ground + 0.2 + 1.6 * r, z: z0 - 0.1 }, 0, 0));
    lab.look(eye, [x0 - 0.1, ground + 0.15, z0 - 0.1], 60);
    lab.caption(`10 kg, held ${(b.p[1] - ground - r).toFixed(2)} m above the sand`);
    await lab.draw();
  });
  await shot('shots/physics/carry_held.jpg');
};
