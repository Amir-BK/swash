/**
 * Regression check: a rock laid down on dry sand and left lying draws no sand up at its sides, not even over a
 * minute (the rims must not grow up the body).
 *
 *   SWASH_SLOTS=1 node tools/shot.mjs --url "/?quality=high" --size 1280x720 --script lab/sandsim/steps/rock-rest.mjs --dir shots/rock-rest --prefix after
 *
 * A boulder (size 2.4, as the big rocks of the scene) and a stone (0.35) are set down gently, 2 cm above the dry
 * sand above the swash, and left lying for 45 s. While they sink in, the log says how fast BodyMaps found them moving
 * over the ground and whether they were on the list of movers. At 0.5, 5, 15, 30 and 45 s after release the sand in a
 * box around each is read back:
 * - the volume of the main grid, of the fine relief and of the transit (litres, change since 0.5 s);
 * - `packedL`: how much sand packed below the body (main grid, fine relief and transit against the sand before it
 *   was laid down, see sandsim_packs in src/sim/sand/grid.wgsl);
 * - the highest rise of the drawn sand beside the body over the sand before, the lowest fine relief below the body,
 *   and how far the body sank.
 * Laid down, nothing may grow: the rise may not grow by more than 1 cm after the first 5 s, and main grid plus fine
 * relief plus transit may not gain more than 0.5 l. The fine relief below the rock loses a few litres over the 45 s
 * (3 to 4 l; 7 l before the sinking and packing below laid-down bodies): logged, not claimed, see the open points
 * in docs/notes/stones-in-sand.md. Photos close to the contact line. A failed claim sets the exit
 * code to 1. One GPU run of about two minutes, alone (SWASH_SLOTS=1).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export default async ({ page, log, args }) => {
  const dir = resolve(String(args.dir ?? 'shots/rock-rest'));
  await mkdir(dir, { recursive: true });
  const prefix = String(args.prefix ?? 'rock-rest');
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
  await page.evaluate(async () => {
    window.__checks = await import('/lab/sandsim/checks.ts');
    // Transit of both buffers, litres, in the box of main cells i0..i1, j0..j1.
    window.__transit = async (i0, j0, i1, j1) => {
      const sand = window.swash.app.world.sand;
      const device = window.swash.app.gpu.device;
      const sums = [];
      for (const src of sand.excess) {
        const buffer = device.createBuffer({ size: src.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        const enc = device.createCommandEncoder();
        enc.copyBufferToBuffer(src, 0, buffer, 0, src.size);
        device.queue.submit([enc.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const v = new Int32Array(buffer.getMappedRange().slice(0));
        buffer.unmap(); buffer.destroy();
        const W = Math.round(Math.sqrt(v.length));
        let s = 0;
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) s += v[(j & (W - 1)) * W + (i & (W - 1))];
        const cell = 72 / sand.size;
        sums.push((s / 16777216) * cell * cell * 1000);
      }
      return sums;
    };
  });

  const x0 = 3, z0 = 7;
  const cases = [
    { name: 'rock', size: 2.4, at: [x0, z0 + 0.5] },
    { name: 'stone', size: 0.35, at: [x0 + 4, z0] },
  ];
  const failed = [];
  for (const c of cases) try {
    const [x, z] = c.at;
    await page.evaluate(({ x, z }) => window.swash.app.world.sand.focus(x, z), { x, z });
    await ev(`swash.look([${x + 3}, 3.5, ${z - 3}], [${x}, 1.1, ${z}], 55)`);
    await ev(`swash.advance(0.5, 2)`);
    const reach = Math.max(1.2, c.size * 0.4 + 1.0);
    const box = [x - reach, z - reach, x + reach, z + reach];
    await page.evaluate(async ({ box }) => {
      const app = window.swash.app;
      window.__before = await window.__checks.Surface.take({ device: app.gpu.device, sand: app.world.sand }, box);
    }, { box });
    // Laid down: the body is made high above the spot, its hull's lowest point found by casting up at it, and it is
    // moved down until that point is 2 cm above the sand, at rest, as a hand lays it down.
    const body = await page.evaluate(({ x, z, size }) => window.swash.drop(x, window.__before.spline(x, z) + 4, z, size, 0, 0, 0), { x, z, size: c.size });
    await ev(`swash.advance(0.02, 1)`);
    const placed = await page.evaluate(({ id, x, z }) => {
      const app = window.swash.app;
      const b = app.physics.bodyState(id);
      let low = Infinity;
      for (let k = 0; k < 64; k++) {
        const a = (k / 64) * 2 * Math.PI, d = (k % 4) * 0.25 * b.radius;
        const hit = app.physics.castBody({ x: b.position.x + Math.cos(a) * d, y: b.position.y - 6, z: b.position.z + Math.sin(a) * d }, { x: 0, y: 1, z: 0 }, 8);
        if (hit && hit.body === id) low = Math.min(low, hit.point.y);
      }
      const below = Number.isFinite(low) ? b.position.y - low : b.radius;
      const y = window.__before.spline(x, z) + below + 0.02;
      app.physics.moveBody(id, { x, y, z }, { x: 0, y: 0, z: 0 });
      return { y, below, radius: b.radius };
    }, { id: body, x, z });
    const dropY = placed.y;
    // While it sinks in: the fastest velocity over the ground that BodyMaps hands the sand for a moving body (only this
    // one moves), and in how many steps it was on the list of movers. Compaction (sandsim_packs) needs both.
    await page.evaluate(() => {
      const maps = window.swash.app.world.sand.bodies;
      const update = maps.update;
      window.__movers = { steps: 0, listed: 0, fastest: 0 };
      maps.update = function (...a) {
        update.apply(this, a);
        window.__movers.steps++;
        if (this.moverCount > 0) window.__movers.listed++;
        for (const t of this.tracks.values()) if (t.still < 0.8) window.__movers.fastest = Math.max(window.__movers.fastest, Math.hypot(t.vx, t.vz));
      };
      window.__unhook = () => { maps.update = update; };
    });
    log(c.name, 'laid down at', JSON.stringify({ x, y: +dropY.toFixed(3), z, radius: +placed.radius.toFixed(2), hullBelowCentre: +placed.below.toFixed(3) }));
    const rows = [];
    let t = 0;
    let first = null;
    for (const at of [0.5, 5, 15, 30, 45]) {
      await ev(at - t > 2 ? `swash.advance(${at - t}, 1)` : `swash.play(${at - t})`);
      t = at;
      const row = await page.evaluate(async ({ id, box }) => {
        const app = window.swash.app;
        const sand = app.world.sand;
        const s = app.physics.bodyState(id);
        const st = await window.swash.body(id);
        const now = await window.__checks.Surface.take({ device: app.gpu.device, sand }, box);
        const v = now.volume(box);
        const n = sand.size, cellOf = (w) => Math.floor((w / 72 + 0.5) * n);
        const tr = await window.__transit(cellOf(box[0]), cellOf(box[1]), cellOf(box[2]), cellOf(box[3]));
        let rise = 0, lowRelief = 0, contact = 0;
        const p = s.position;
        for (let zz = box[1]; zz <= box[3]; zz += 0.01) for (let xx = box[0]; xx <= box[2]; xx += 0.01) {
          const h = now.height(xx, zz);
          const hit = app.physics.castBody({ x: xx, y: h + 4, z: zz }, { x: 0, y: -1, z: 0 }, 4.05);
          if (hit && hit.body === id) {
            lowRelief = Math.min(lowRelief, now.relief(Math.floor(xx / (72 / 12288)), Math.floor(zz / (72 / 12288))));
            continue;
          }
          const d = h - window.__before.height(xx, zz);
          rise = Math.max(rise, d);
        }
        const was = window.__before.volume(box);
        return { main: v.main, fine: v.fine, transit: tr, rise, lowRelief, y: p.y, sink: st.sink, asleep: st.asleep, packed: was.main + was.fine - (v.main + v.fine + tr[0]) };
      }, { id: body, box });
      if (!first) {
        first = row;
        const m = await page.evaluate(() => { window.__unhook(); return window.__movers; });
        log(c.name, 'while it sank in: steps', m.steps, 'on the mover list', m.listed, 'fastest over the ground m/s', +m.fastest.toFixed(3));
      }
      const out = {
        t: at, riseCm: +(row.rise * 100).toFixed(1), mainL: +(row.main - first.main).toFixed(2), fineL: +(row.fine - first.fine).toFixed(2),
        transitL: row.transit.map((v) => +v.toFixed(2)), totalL: +((row.main + row.fine + row.transit[0]) - (first.main + first.fine + first.transit[0])).toFixed(2),
        lowReliefCm: +(row.lowRelief * 100).toFixed(1), packedL: +row.packed.toFixed(1), y: +row.y.toFixed(3), sinkCm: +((row.sink ?? 0) * 100).toFixed(1), asleep: row.asleep,
      };
      rows.push(out);
      log(c.name, JSON.stringify(out));
      if (at === 5 && c.name === 'rock') {
        const b = await ev(`swash.body(${body})`);
        const p = b.position, r = b.radius;
        await ev(`swash.look(${JSON.stringify([p.x + 1.3 * r + 0.6, p.y + 0.5 * r + 0.4, p.z - 1.3 * r - 0.6])}, [${p.x + 0.3 * r}, ${p.y - 0.5 * r}, ${p.z - 0.3 * r}], 50)`);
        await ev(`swash.advance(0.02, 2)`);
        await photo(`${c.name}-5s`);
      }
    }
    if (c.name === 'rock') {
      const b = await ev(`swash.body(${body})`);
      const p = b.position, r = b.radius;
      await ev(`swash.look(${JSON.stringify([p.x + 1.3 * r + 0.6, p.y + 0.5 * r + 0.4, p.z - 1.3 * r - 0.6])}, [${p.x + 0.3 * r}, ${p.y - 0.5 * r}, ${p.z - 0.3 * r}], 50)`);
      await ev(`swash.advance(0.02, 2)`);
      await photo(`${c.name}-45s`);
    } else {
      const b = await ev(`swash.body(${body})`);
      const p = b.position;
      await ev(`swash.look(${JSON.stringify([p.x + 0.7, p.y + 0.5, p.z - 0.7])}, [${p.x}, ${p.y - 0.05}, ${p.z}], 50)`);
      await ev(`swash.advance(0.02, 2)`);
      await photo(`${c.name}-45s`);
    }
    const at5 = rows.find((r) => r.t === 5), last = rows[rows.length - 1];
    if (last.riseCm - at5.riseCm > 1) failed.push(`${c.name}: the sand beside it rose by ${(last.riseCm - at5.riseCm).toFixed(1)} cm from 5 to 45 s`);
    if (last.totalL > 0.5) failed.push(`${c.name}: the sand grew by ${last.totalL} l`);
    if (last.totalL < -0.5) log(c.name, `lost ${(-last.totalL).toFixed(1)} l, the fine relief below it`);
  } catch (e) { failed.push(`${c.name} failed`); log(c.name, 'failed', String(e?.stack ?? e).slice(0, 800)); }
  if (failed.length) throw new Error(failed.join('; '));
  log('nothing grew beside either body');
};
