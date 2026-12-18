/**
 * Regression check: the sand a thrown body pushes aside lies at the angle of repose, with no wall around it.
 *
 *   SWASH_SLOTS=1 node tools/shot.mjs --url "/?quality=high" --size 1280x720 --script lab/sandsim/steps/rock-wall.mjs --dir shots/rock-wall --prefix after
 *
 * A boulder of 1.6 m (god mode) and a stone of 0.35 m (an ordinary throw) are thrown onto dry sand above the swash,
 * towards the land. Photos close and a little from above (`<prefix>-<case>-impact`, `-rest`) and
 * low from the side the body ploughed towards (`-back`). Then the drawn sand is measured on 24 rays around each body,
 * from where it shows beside the body (seen from above) outward, in steps of 1 cm: per ray the steepest step, how many
 * cm of height lie on steps steeper than 45 degrees, the highest rise over the sand before the throw and where the sand
 * shows. A ray with more than 3 cm on such steps is a wall: loose dry sand stands at about 31 degrees. Any wall sets the
 * exit code to 1. See "Sand wall at a thrown boulder" in docs/notes/stones-in-sand.md; rock-diag.mjs beside this file
 * reads the sand cell by cell where this finds a wall.
 *
 * One GPU run of about a minute: run it only when the sand around bodies changes (src/sim/sand/grid.wgsl, detail.wgsl,
 * the crater in src/physics), alone (SWASH_SLOTS=1).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export default async ({ page, log, args }) => {
  const dir = resolve(String(args.dir ?? 'shots/rock-wall'));
  await mkdir(dir, { recursive: true });
  const prefix = String(args.prefix ?? 'rock-wall');
  const gpu = await page.evaluate(() => { const i = window.swash.app.gpu.info; return [i.vendor, i.architecture, i.description].join(' | '); });
  log('gpu:', gpu);
  if (/swiftshader|llvmpipe|basic render|software/i.test(gpu)) throw new Error('software renderer, stopping');
  const ev = (code) => page.evaluate(code);
  const photo = async (name) => {
    const data = await page.evaluate(async () => {
      const blob = await window.swash.photo();
      return await new Promise((done) => { const r = new FileReader(); r.onload = () => done(r.result); r.readAsDataURL(blob); });
    });
    await writeFile(resolve(dir, `${prefix}-${name}.png`), Buffer.from(String(data).split(',')[1], 'base64'));
    log('photo', name);
  };
  await ev(`swash.advance(8, 1)`);
  await page.evaluate(async () => { window.__checks = await import('/lab/sandsim/checks.ts'); });

  // A dry spot: along x, inland from the swash, where the sand lies about a metre above the sea.
  const spot = await page.evaluate(async () => {
    const app = window.swash.app;
    const { Surface } = window.__checks;
    const lab = { device: app.gpu.device, sand: app.world.sand };
    const x = 3.0;
    const s = await Surface.take(lab, [x - 0.5, -14, x + 0.5, 14]);
    const sea = app.world.water.seaLevel;
    const land = s.spline(x, 10) > s.spline(x, -10) ? 1 : -1;
    // Up from the sea: the first place 0.95 m above it with gentle ground around.
    const zs = [];
    for (let z = -14; z <= 14; z += 0.5) zs.push(z);
    zs.sort((a, b) => land * (a - b));
    let best = null;
    for (const z of zs) {
      const h = s.spline(x, z) - sea;
      const slope = Math.abs(s.spline(x, z + 1) - s.spline(x, z - 1)) / 2;
      if (h > 0.95 && slope < 0.15) { best = z; break; }
    }
    return { x, z: best, land, sea };
  });
  log('spot', JSON.stringify(spot));
  if (spot.z === null) spot.z = 9 * spot.land;

  const cases = [
    { name: 'rock', size: 1.6, at: [spot.x, spot.z], v: 5.5, fall: 2.2 },
    { name: 'stone', size: 0.35, at: [spot.x + 4, spot.z], v: 4.5, fall: 1.2 },
  ];
  const walls = [];
  for (const c of cases) try {
    const [x0, z0] = c.at;
    const land = spot.land;
    // Camera near the spot first, so that the fine relief is centred there.
    await page.evaluate(({ x0, z0 }) => window.swash.app.world.sand.focus(x0, z0 + 1), { x0, z0 });
    await ev(`swash.look([${x0 + 3}, 2.5 + ${spot.sea} + 1.2, ${z0 - land * 2}], [${x0}, ${spot.sea + 1.1}, ${z0 + land}], 55)`);
    await ev(`swash.advance(0.5, 2)`);
    await page.evaluate(async ({ x0, z0 }) => {
      const app = window.swash.app;
      window.__before = await window.__checks.Surface.take({ device: app.gpu.device, sand: app.world.sand }, [x0 - 3, z0 - 3, x0 + 3, z0 + 6]);
    }, { x0, z0 });
    const id = await page.evaluate(({ x0, z0, c, land }) => {
      const s = window.__before.spline(x0, z0);
      // Thrown towards the land, from a little above, as a god throws.
      return window.swash.drop(x0, s + c.fall + c.size * 0.4, z0 - land * 1.0, c.size, 0, -1.5, land * c.v);
    }, { x0, z0, c, land });
    let s = await ev(`swash.body(${id})`);
    log(c.name, 'mass', s.mass.toFixed(0), 'radius', s.radius.toFixed(2));
    let t = 0;
    for (; t < 3 && s.load < 1; t += 0.05) { await ev(`swash.play(0.05)`); s = await ev(`swash.body(${id})`); }
    log(c.name, 'hit after', t.toFixed(2), JSON.stringify(s.position));
    await ev(`swash.play(0.25)`);
    s = await ev(`swash.body(${id})`);
    const p0 = s.position;
    const r = s.radius;
    // Close, a little from above.
    await ev(`swash.look(${JSON.stringify([p0.x + 1.6 * r + 1.0, p0.y + 1.1 * r + 0.9, p0.z - land * (1.6 * r + 0.8)])}, [${p0.x}, ${p0.y - 0.2 * r}, ${p0.z}], 55)`);
    await ev(`swash.play(0.05)`);
    await photo(`${c.name}-impact`);
    await ev(`swash.play(2.5)`);
    s = await ev(`swash.body(${id})`);
    log(c.name, 'rest', JSON.stringify({ p: s.position, sink: s.sink, asleep: s.asleep }));
    const p = s.position;
    await ev(`swash.look(${JSON.stringify([p.x + 1.6 * r + 1.0, p.y + 1.1 * r + 0.9, p.z - land * (1.6 * r + 0.8)])}, [${p.x}, ${p.y - 0.2 * r}, ${p.z}], 55)`);
    await ev(`swash.advance(0.02, 2)`);
    await photo(`${c.name}-rest`);
    // From the side it ploughed towards, low.
    await ev(`swash.look(${JSON.stringify([p.x - 1.4 * r - 0.8, p.y + 0.6 * r + 0.5, p.z + land * (1.4 * r + 0.8)])}, [${p.x}, ${p.y - 0.3 * r}, ${p.z}], 55)`);
    await ev(`swash.advance(0.02, 2)`);
    await photo(`${c.name}-back`);
    const m = await page.evaluate(async ({ id, p, r }) => {
      const app = window.swash.app;
      const reach = r + 1.2;
      const now = await window.__checks.Surface.take({ device: app.gpu.device, sand: app.world.sand }, [p.x - reach - 0.1, p.z - reach - 0.1, p.x + reach + 0.1, p.z + reach + 0.1]);
      const before = window.__before;
      const rays = [];
      let worst = 0, walls = 0, rimMax = 0, deepest = 0;
      for (let k = 0; k < 24; k++) {
        const a = (k / 24) * 2 * Math.PI, dx = Math.cos(a), dz = Math.sin(a);
        let prev = null, maxSlope = 0, steepRun = 0, rim = 0, low = 0, first = null;
        for (let d = 0; d <= reach; d += 0.01) {
          const x = p.x + dx * d, z = p.z + dz * d;
          const h = now.height(x, z);
          // Only sand that shows from above: not below the body.
          const hit = app.physics.castBody({ x, y: h + 4, z }, { x: 0, y: -1, z: 0 }, 4.05);
          if (hit && hit.body === id) { prev = null; continue; }
          if (first === null) first = d;
          rim = Math.max(rim, h - before.height(x, z));
          low = Math.min(low, h - before.height(x, z));
          if (prev !== null) {
            const slope = Math.abs(h - prev) / 0.01;
            if (d - first > 0.015) maxSlope = Math.max(maxSlope, slope);
            if (slope > 1) steepRun += Math.abs(h - prev);
          }
          prev = h;
        }
        const deg = (Math.atan(maxSlope) * 180) / Math.PI;
        rays.push([Math.round(deg), +(steepRun * 100).toFixed(1), +(rim * 100).toFixed(1), first === null ? null : +(first - r).toFixed(2)]);
        worst = Math.max(worst, deg); walls += steepRun > 0.03 ? 1 : 0; rimMax = Math.max(rimMax, rim); deepest = Math.min(deepest, low);
      }
      return { worst: Math.round(worst), raysWithWallOver3cm: walls, rimCm: +(rimMax * 100).toFixed(1), lowestCm: +(deepest * 100).toFixed(1), rays };
    }, { id, p, r });
    log(c.name, 'measure (per ray from +x towards +z: steepest deg, cm of height on >45 deg, rise cm, first visible beyond r m)', JSON.stringify(m));
    if (m.raysWithWallOver3cm > 0) walls.push(`${c.name}: ${m.raysWithWallOver3cm} rays with a wall`);
  } catch (e) { walls.push(`${c.name} failed`); log(c.name, 'failed', String(e?.stack ?? e).slice(0, 800)); }
  if (walls.length) throw new Error(`sand wall around a body: ${walls.join(', ')}`);
  log('no wall around either body');
};
