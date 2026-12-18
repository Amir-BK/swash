/**
 * The controls on the real beach (simulation, physics, new sand, UI), driven by real browser input:
 *   node tools/shot.mjs --url "lab/controls/beach.html" --script lab/controls/steps/beach.mjs --size 1280x720
 * PART=start,cost,cursor,dig,walk,carry,wade limits it. Numbers are claims; a false one ends with exit code 1.
 */
const OUT = 'shots/controls/beach';

export default async ({ page, shot, sleep, log }) => {
  const parts = (process.env.PART ?? 'start,cost,cursor,dig,walk,carry,wade').split(',');
  let failed = 0;
  const claim = (what, good, detail = '') => { if (!good) failed++; log(`${good ? 'ok  ' : 'FAIL'} ${what}${detail !== '' ? `: ${detail}` : ''}`); };
  const state = () => page.evaluate(() => window.lab.state());
  const view = (position, yaw, pitch, stance = 1.7) => page.evaluate(([p, y, x, s]) => {
    const { controls } = window.lab;
    controls.setTool('hand');
    controls.applyView({ position: p, yaw: y, pitch: x, fov: 60, mode: 'walk', stance: s }, { duration: 0 });
  }, [position, yaw, pitch, stance]);
  /** Pixel of a world point, or null behind the camera. */
  const pixel = (p) => page.evaluate(([x, y, z]) => {
    const { camera } = window.lab.view;
    const v = camera.position.clone().set(x, y, z).project(camera);
    return v.z > 1 || v.z < -1 ? null : [((v.x + 1) / 2) * innerWidth, ((1 - v.y) / 2) * innerHeight];
  }, [p.x, p.y, p.z]);
  const body = (id) => page.evaluate((i) => window.lab.physics.bodyState(i), id);
  const { mouse, keyboard } = page;
  const W = await page.evaluate(() => innerWidth), H = await page.evaluate(() => innerHeight);
  const glide = async (from, to, seconds) => {
    const n = Math.max(2, Math.round(seconds * 120)), t0 = Date.now();
    for (let i = 1; i <= n; i++) {
      const u = i / n, s = u * u * (3 - 2 * u);
      await mouse.move(from[0] + (to[0] - from[0]) * s, from[1] + (to[1] - from[1]) * s);
      const ahead = t0 + (i / n) * seconds * 1000 - Date.now();
      if (ahead > 1) await sleep(ahead);
    }
  };
  const part = async (name, run) => {
    if (!parts.includes(name)) return;
    try { await run(); } catch (e) { claim(`${name} ran through`, false, e.message); }
  };

  await part('start', async () => {
    await sleep(1500);
    const s = await state();
    log(`     start: ${s.mode} eye ${s.position.x.toFixed(2)} ${s.position.y.toFixed(2)} ${s.position.z.toFixed(2)}, depth at feet ${s.depthAtFeet.toFixed(2)}, bodies ${await page.evaluate(() => window.lab.physics.bodyCount)}`);
    const ground = await page.evaluate(() => { const { x, z } = window.lab.state().position; return window.lab.physics.sample(x, z); });
    claim('eyes 1.7 m over the sand', Math.abs(s.position.y - ground.sand - 1.7) < 0.06, (s.position.y - ground.sand).toFixed(3));
    await shot(`${OUT}/start.png`);
  });

  await part('cost', async () => {
    // What one question to the physics costs on this machine, as the minimum of five rounds.
    const cost = await page.evaluate(() => {
      const { physics, state } = window.lab;
      const eye = state().position;
      const rounds = { pick: [], ground: [], sample: [] };
      for (let r = 0; r < 5; r++) {
        let t = performance.now();
        for (let i = 0; i < 400; i++) { const a = i * 0.0157, b = -0.1 - (i % 20) * 0.03; physics.pickBody(eye, { x: Math.sin(a) * Math.cos(b), y: Math.sin(b), z: -Math.cos(a) * Math.cos(b) }, 8); }
        rounds.pick.push((performance.now() - t) / 400);
        t = performance.now();
        for (let i = 0; i < 400; i++) { const a = i * 0.0157, b = -0.1 - (i % 20) * 0.03; physics.pickGround(eye, { x: Math.sin(a) * Math.cos(b), y: Math.sin(b), z: -Math.cos(a) * Math.cos(b) }, 60); }
        rounds.ground.push((performance.now() - t) / 400);
        t = performance.now();
        for (let i = 0; i < 400; i++) physics.sample(eye.x + (i % 20) * 0.1, eye.z - (i / 20) * 0.1);
        rounds.sample.push((performance.now() - t) / 400);
      }
      const stat = (v) => { const s = [...v].sort((a, b) => a - b); return { min: s[0] * 1000, median: s[2] * 1000 }; };
      return { pick: stat(rounds.pick), ground: stat(rounds.ground), sample: stat(rounds.sample) };
    });
    log(`     microseconds per call, min / median of 5 rounds: pickBody ${cost.pick.min.toFixed(1)} / ${cost.pick.median.toFixed(1)}, pickGround ${cost.ground.min.toFixed(1)} / ${cost.ground.median.toFixed(1)}, sample ${cost.sample.min.toFixed(1)} / ${cost.sample.median.toFixed(1)}`);
  });

  await part('cursor', async () => {
    await view([-4, 1.7, 1.5], -0.82, -0.32);
    await sleep(600);
    for (const [name, x, y] of [['sand', 0.42, 0.86], ['wet', 0.62, 0.62], ['far', 0.75, 0.5], ['sky', 0.5, 0.12]]) {
      await mouse.move(x * W - 3, y * H);
      await mouse.move(x * W, y * H);
      await sleep(350);
      const s = await state();
      log(`     ${name}: cursor ${s.cursor.kind} ${s.cursor.visible ? 'shown' : 'hidden'}, hover ${s.hover.kind} at ${s.hover.distance.toFixed(2)} m`);
      if (name !== 'sky') await shot(`${OUT}/cursor-${name}.png`, { clip: { x: Math.max(0, x * W - 240), y: Math.max(0, Math.min(H - 300, y * H - 150)), width: 480, height: 300 } });
    }
    // The nearest movable stone that can be seen.
    const ids = await page.evaluate(() => { const p = window.lab.physics; const out = []; for (let i = 0; i < p.bodyCount; i++) { const b = p.bodyState(i); if (b.mass < 60 && b.mass > 0.5) out.push([i, b.position.x, b.position.y, b.position.z, b.mass]); } return out; });
    const eye = (await state()).position;
    ids.sort((a, b) => Math.hypot(a[1] - eye.x, a[3] - eye.z) - Math.hypot(b[1] - eye.x, b[3] - eye.z));
    for (const [id, x, y, z, mass] of ids.slice(0, 6)) {
      const at = await pixel({ x, y, z });
      if (!at || at[0] < 40 || at[0] > W - 40 || at[1] < 40 || at[1] > H - 40) continue;
      await mouse.move(at[0], at[1]);
      await sleep(350);
      const s = await state();
      claim(`stone ${id} of ${mass.toFixed(1)} kg offers a grip`, s.cursor.kind === 'grab' && s.hover.body === id, `${s.cursor.kind} ${s.hover.kind} ${s.hover.body}`);
      await shot(`${OUT}/cursor-stone.png`, { clip: { x: Math.max(0, Math.min(W - 480, at[0] - 240)), y: Math.max(0, Math.min(H - 300, at[1] - 150)), width: 480, height: 300 } });
      break;
    }
  });

  await part('dig', async () => {
    await view([-5.5, 1.7, 3.0], 0.1, -0.62);
    await sleep(500);
    await page.evaluate(() => window.lab.controls.setTool('shovel'));
    const spot = [0.5 * W, 0.62 * H];
    await mouse.move(spot[0], spot[1]);
    await sleep(300);
    const before = await state();
    const p = before.hover.point;
    const was = await page.evaluate(([x, z]) => window.lab.physics.sample(x, z).sand, [p.x, p.z]);
    await mouse.down();
    await sleep(1400);
    await mouse.up();
    await sleep(700);
    const now = await page.evaluate(([x, z]) => window.lab.physics.sample(x, z).sand, [p.x, p.z]);
    claim('the shovel dug a hole under the pointer', was - now > 0.08, `${((was - now) * 100).toFixed(1)} cm deep`);
    await page.evaluate(() => window.lab.controls.setTool('stick'));
    await mouse.move(0.3 * W, 0.8 * H);
    await mouse.down();
    for (let i = 0; i <= 50; i++) { await mouse.move(0.3 * W + 6 * i, 0.8 * H - 40 * Math.sin(i / 7)); await sleep(10); }
    await mouse.up();
    await page.evaluate(() => window.lab.controls.setTool('pour'));
    await mouse.move(0.72 * W, 0.7 * H);
    await mouse.down();
    await sleep(1000);
    await mouse.up();
    await page.evaluate(() => window.lab.controls.setTool('hand'));
    await mouse.move(0.5 * W, 0.3 * H);
    await sleep(900);
    await shot(`${OUT}/dig.png`);
    log(`     events: ${JSON.stringify(await page.evaluate(() => window.lab.counts))}`);
  });

  await part('walk', async () => {
    // Along the dry beach towards the east, where nothing stands in the way.
    await view([-5, 1.7, 4], -Math.PI / 2, -0.12);
    await sleep(400);
    await page.evaluate(() => { window.lab.record.length = 0; });
    await keyboard.down('KeyW');
    await sleep(3000);
    await keyboard.up('KeyW');
    await sleep(800);
    const rec = await page.evaluate(() => window.lab.record.slice());
    const way = Math.hypot(rec.at(-1).x - rec[0].x, rec.at(-1).z - rec[0].z);
    const going = rec.filter((r) => r.t - rec[0].t > 0.6 && r.t - rec[0].t < 3);
    const speed = Math.hypot(going.at(-1).x - going[0].x, going.at(-1).z - going[0].z) / (going.at(-1).t - going[0].t);
    log(`     frames ${rec.length}, frame time ${Math.min(...rec.map((r) => r.dt * 1000)).toFixed(1)} .. ${Math.max(...rec.map((r) => r.dt * 1000)).toFixed(1)} ms`);
    claim('walks 1.2-1.6 m/s, an unhurried walk on sand', speed > 1.2 && speed < 1.65, `${speed.toFixed(2)} m/s, ${way.toFixed(2)} m in all`);
    // Head bob: the height minus its mean over one step, which the bob itself averages out.
    const period = 0.72 * (speed / 1.4) ** 0.65 / speed;
    const bob = going.map((r) => {
      const near = going.filter((q) => Math.abs(q.t - r.t) <= period / 2);
      return r.y - near.reduce((a, q) => a + q.y, 0) / near.length;
    }).slice(Math.ceil(going.length * 0.2), Math.floor(going.length * 0.8));
    const bobRange = (Math.max(...bob) - Math.min(...bob)) * 100;
    claim('head bob about a centimetre at the default setting', bobRange > 0.4 && bobRange < 1.6, `${bobRange.toFixed(2)} cm`);
    // The eyes over the sand, at 24 moments; the physics answers some 30 points a frame sharply.
    const picks = going.filter((_, i) => i % Math.max(1, Math.floor(going.length / 24)) === 0).slice(0, 24);
    const over = await page.evaluate((ps) => ps.map((p) => p.y - window.lab.physics.sample(p.x, p.z).sand), picks.map((r) => ({ x: r.x, y: r.y, z: r.z })));
    claim('eyes 1.70 m over the sand while walking', over.every((o) => Math.abs(o - 1.7) < 0.05), `${Math.min(...over).toFixed(3)} .. ${Math.max(...over).toFixed(3)} m`);
    const steps = await page.evaluate(() => window.lab.counts);
    claim('left and right prints', (steps['foot-left'] ?? 0) > 1 && (steps['foot-right'] ?? 0) > 1, `${steps['foot-left']} / ${steps['foot-right']}`);
    await page.evaluate(() => { const { controls } = window.lab; const v = controls.saveView(); controls.applyView({ ...v, yaw: v.yaw + Math.PI, pitch: -0.5 }, { duration: 0 }); });
    await sleep(900);
    await shot(`${OUT}/walk-prints.png`);
  });

  await part('carry', async () => {
    // Looking down by 40 degrees, as one does while carrying.
    await view([-1.6, 1.7, 1.6], 0.15, -0.7);
    await sleep(700);
    const ids = await page.evaluate(() => { const p = window.lab.physics; const out = []; for (let i = 0; i < p.bodyCount; i++) { const b = p.bodyState(i); if (b.mass < 40 && b.mass > 1) out.push([i, b.position.x, b.position.y, b.position.z, b.mass]); } return out; });
    let taken = null;
    for (const [id, x, y, z, mass] of ids) {
      const at = await pixel({ x, y, z });
      if (!at || at[0] < 60 || at[0] > W - 60 || at[1] < 60 || at[1] > H - 60) continue;
      await mouse.move(at[0], at[1]);
      await sleep(300);
      const s = await state();
      if (s.cursor.kind !== 'grab' || s.hover.body !== id) continue;
      taken = { id, mass, at };
      break;
    }
    claim('a stone within reach to take', taken !== null);
    if (!taken) return;
    await mouse.down();
    await glide(taken.at, [0.5 * W, 0.5 * H], 0.5);
    await sleep(900);
    const s = await state();
    const held = await body(taken.id);
    const ground = await page.evaluate(([x, z]) => window.lab.physics.sample(x, z).sand, [held.position.x, held.position.z]);
    const ahead = Math.hypot(held.position.x - s.position.x, held.position.z - s.position.z);
    claim(`stone of ${taken.mass.toFixed(1)} kg in the hand`, s.carrying === taken.id);
    // Target: in the middle of the picture, 1.6 m ahead (+-0.2) and 0.2 m over the sand.
    claim('held in the middle of the picture, 1.6 m ahead', ahead > 1.3 && ahead < 1.95 && held.position.y - ground > 0.05 && held.position.y - ground < 0.5, `${ahead.toFixed(2)} m ahead, ${(held.position.y - ground).toFixed(2)} m over the sand`);
    await shot(`${OUT}/carry-held.png`);
    await keyboard.down('KeyE');
    await sleep(500);
    await keyboard.up('KeyE');
    // A quick flick upwards, let go in motion.
    const t0 = Date.now();
    for (let i = 1; i <= 14; i++) { await mouse.move(0.5 * W + 2 * i, 0.5 * H - 16 * i); while (Date.now() - t0 < i * 8) await sleep(1); }
    await mouse.up();
    await sleep(120);
    const flying = await body(taken.id);
    const speed = Math.hypot(flying.velocity.x, flying.velocity.y, flying.velocity.z);
    claim('thrown out of the hand', speed > 2 && (await state()).carrying === null, `${speed.toFixed(2)} m/s`);
    await sleep(300);
    await shot(`${OUT}/carry-thrown.png`);
    await sleep(1500);
  });

  await part('wade', async () => {
    // The water is 0.8 m deep 11 m out and 1.3 m deep at about 17 m.
    await view([-3, 1.7, -11], 0, -0.08);
    await sleep(500);
    await keyboard.down('KeyW');
    let s = await state();
    for (let i = 0; i < 60 && s.mode !== 'swim'; i++) { await sleep(250); s = await state(); }
    await keyboard.up('KeyW');
    claim('wades in and swims', s.mode === 'swim', `${s.mode} in ${s.depthAtFeet.toFixed(2)} m of water at z ${s.position.z.toFixed(1)}`);
    await sleep(800);
    await shot(`${OUT}/wade-swim.png`);
    await keyboard.down('KeyC');
    await sleep(1600);
    await keyboard.up('KeyC');
    await sleep(400);
    s = await state();
    claim('C dives', s.mode === 'dive' && s.submersion > 0.9, `${s.mode}, submersion ${s.submersion.toFixed(2)}, eye ${s.position.y.toFixed(2)}`);
    await shot(`${OUT}/wade-dive.png`);
    await keyboard.down('Space');
    await sleep(2500);
    await keyboard.up('Space');
    s = await state();
    claim('Space brings the diver up', s.submersion < 0.5, `${s.mode}, submersion ${s.submersion.toFixed(2)}`);
  });

  const cpu = await page.evaluate(() => window.lab.cpu());
  log(`     update() in ms over ${cpu.n} frames, without sand and water: min ${cpu.min.toFixed(3)}, median ${cpu.median.toFixed(3)}, mean ${cpu.mean.toFixed(3)}, p99 ${cpu.p99.toFixed(3)}, max ${cpu.max.toFixed(3)}`);
  log(`     sand and water called from it: median ${cpu.called.median.toFixed(3)}, mean ${cpu.called.mean.toFixed(3)}, p99 ${cpu.called.p99.toFixed(3)}, max ${cpu.called.max.toFixed(3)}`);
  if (failed) { log(`${failed} claims failed`); process.exitCode = 1; }
};
