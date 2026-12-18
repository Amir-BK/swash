/**
 * Real input through the browser on the mock world, with pictures:
 *   node tools/shot.mjs --url "lab/controls/" --script lab/controls/steps/live.mjs --size 1280x720
 * PART=look,cursor,dig,carry,walk,touch,lock limits it. Numbers are claims, a false one ends with exit code 1.
 * Positions are written for a window of 1920 x 1080 and scaled to the real one.
 */
const OUT = 'shots/controls';

export default async ({ page, shot, sleep, log }) => {
  const parts = (process.env.PART ?? 'cursor,look,dig,carry,walk,lock,touch').split(',');
  let failed = 0;
  const claim = (what, good, detail = '') => { if (!good) failed++; log(`${good ? 'ok  ' : 'FAIL'} ${what}${detail !== '' ? `: ${detail}` : ''}`); };
  const state = () => page.evaluate(() => window.lab.state());
  const W = await page.evaluate(() => innerWidth), H = await page.evaluate(() => innerHeight);
  const k = W / 1920;
  const raw = page.mouse;
  const mouse = {
    move: (x, y, o) => raw.move(x * k, y * k, o),
    down: (o) => raw.down(o),
    up: (o) => raw.up(o),
    wheel: (dx, dy) => raw.wheel(dx, dy),
    dblclick: (x, y, o) => raw.dblclick(x * k, y * k, o),
  };
  const clipAround = (x, y) => ({ clip: { x: Math.min(W - 640 * k, Math.max(0, (x - 320) * k)), y: Math.min(H - 400 * k, Math.max(0, (y - 200) * k)), width: 640 * k, height: 400 * k } });
  // Waits two frames, so that the state read next already shows the new view.
  const reset = (position = [-4, 1.7, 1.5], yaw = -0.82, pitch = -0.22) => page.evaluate(([p, y, x]) => {
    window.lab.controls.setTool('hand');
    window.lab.controls.applyView({ position: p, yaw: y, pitch: x, fov: 60, mode: 'walk', stance: 1.7 }, { duration: 0 });
    return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  }, [position, yaw, pitch]);
  /** Where a body appears on the screen. */
  const onScreen = (id) => page.evaluate((i) => {
    const { p } = window.lab.world.bodies[i];
    const v = window.lab.camera.position.clone().set(p.x, p.y, p.z).project(window.lab.camera);
    return [((v.x + 1) / 2) * innerWidth, ((1 - v.y) / 2) * innerHeight];
  }, id).then(([x, y]) => [x / k, y / k]);
  const { keyboard } = page;
  /** Moves the mouse in real time along a path. */
  const glide = async (from, to, seconds) => {
    const n = Math.max(2, Math.round(seconds * 120)), t0 = Date.now();
    for (let i = 1; i <= n; i++) {
      const u = i / n, s = u * u * (3 - 2 * u);
      await mouse.move(from[0] + (to[0] - from[0]) * s, from[1] + (to[1] - from[1]) * s);
      const ahead = t0 + (i / n) * seconds * 1000 - Date.now();
      if (ahead > 1) await sleep(ahead);
    }
  };

  if (parts.includes('cursor')) {
    await reset();
    const spots = [['sand', 620, 900], ['waterline', 900, 620], ['water', 1180, 560], ['far', 1300, 470], ['sky', 900, 150]];
    for (const [name, x, y] of spots) {
      await mouse.move(x - 4, y);
      await mouse.move(x, y);
      await sleep(320);
      const s = await state();
      log(`     ${name}: ${s.cursor.kind}, hover ${s.hover.kind} ${s.hover.distance.toFixed(2)} m`);
      await shot(`${OUT}/cursor-${name}.png`, clipAround(x, y));
    }
    for (const [name, id] of [['stone', 0], ['pebble', 2], ['heavy', 7], ['boulder', 8]]) {
      const [x, y] = await onScreen(id);
      await mouse.move(x, y);
      await sleep(300);
      const s = await state();
      log(`     ${name}: ${s.cursor.kind}, hover ${s.hover.kind} body ${s.hover.body}`);
      if (id < 3) claim(`${name} can be grabbed`, s.cursor.kind === 'grab' && s.hover.body === id);
      await shot(`${OUT}/cursor-${name}.png`, clipAround(x, y));
    }
    await page.evaluate(() => window.lab.controls.setTool('shovel'));
    await mouse.move(620, 900);
    await sleep(300);
    await shot(`${OUT}/cursor-shovel.png`);
  }

  if (parts.includes('look')) {
    await reset();
    await mouse.move(500, 500);
    await sleep(200);
    await page.evaluate(() => window.lab.start());
    await mouse.down({ button: 'right' });
    await glide([500, 500], [1100, 430], 0.7);
    await sleep(200);
    await mouse.up({ button: 'right' });
    await sleep(500);
    const rec = await page.evaluate(() => window.lab.stop());
    const turned = rec.at(-1).yaw - rec[0].yaw;
    claim(`${(600 * k).toFixed(0)} px turn the view by 2.1 mrad per pixel, scaled to this lens`, Math.abs(turned + 600 * k * 0.0021 * (Math.tan(Math.PI / 6) / Math.tan(27.5 * Math.PI / 180))) < 0.002, `${(turned * 57.3).toFixed(2)} degrees`);
    const speed = rec.slice(1).map((r, i) => (r.yaw - rec[i].yaw) / r.dt);
    let back = 0;
    for (const v of speed) back = Math.max(back, v);
    claim('never swings back', back < 1e-6, back.toExponential(1));
    const jerk = speed.slice(1).map((v, i) => Math.abs(v - speed[i]));
    log(`     frames ${rec.length}, fastest ${(Math.max(...speed.map(Math.abs)) * 57.3).toFixed(0)} deg/s, largest change between frames ${(Math.max(...jerk) * 57.3).toFixed(0)} deg/s, frame times ${Math.min(...rec.map((r) => r.dt * 1000)).toFixed(1)} .. ${Math.max(...rec.map((r) => r.dt * 1000)).toFixed(1)} ms`);
    await mouse.move(1200, 200);
    await mouse.down();
    await glide([1200, 200], [600, 260], 0.5);
    await mouse.up();
    await sleep(700);
    await shot(`${OUT}/look-dragged.png`);
  }

  if (parts.includes('dig')) {
    await reset([-4, 1.7, 3.5], 0.15, -0.5);
    await page.evaluate(() => window.lab.controls.setTool('shovel'));
    await mouse.move(760, 620);
    await sleep(250);
    await mouse.down();
    await sleep(900);
    await shot(`${OUT}/dig-hole.png`);
    await glide([760, 620], [1180, 560], 0.9);
    await mouse.up();
    await sleep(150);
    await page.evaluate(() => window.lab.controls.setTool('pour'));
    await mouse.move(1250, 760);
    await mouse.down();
    await mouse.wheel(0, -200);
    await sleep(900);
    await mouse.up();
    await page.evaluate(() => window.lab.controls.setTool('stick'));
    await mouse.move(420, 840);
    await mouse.down();
    for (let i = 0; i <= 60; i++) { await mouse.move(420 + 8 * i, 840 + 70 * Math.sin(i / 8)); await sleep(8); }
    await mouse.up();
    await page.evaluate(() => window.lab.controls.setTool('hand'));
    await mouse.move(1000, 900);
    await mouse.down();
    await glide([1000, 900], [1500, 960], 0.8);
    await shot(`${OUT}/dig-all.png`);
    await mouse.up();
    const s = await page.evaluate(() => window.lab.counts);
    claim('every tool has worked the sand', ['dig', 'pour', 'groove', 'press', 'smooth'].every((k) => s[k] > 3), JSON.stringify(s));
  }

  if (parts.includes('carry')) {
    await reset([-2.6, 1.7, 1.2], 0, -0.45);
    await sleep(200);
    const from = await onScreen(0);
    await mouse.move(...from);
    await sleep(250);
    await mouse.down();
    await glide(from, [960, 520], 0.5);
    await sleep(500);
    const held = await onScreen(0);
    claim('the stone follows the pointer', Math.hypot(held[0] - 960, held[1] - 520) < 70, held.map((v) => v.toFixed(0)).join(', '));
    await shot(`${OUT}/carry-1-held.png`);
    await keyboard.down('KeyE');
    await sleep(500);
    await keyboard.up('KeyE');
    await keyboard.down('KeyW');
    await sleep(700);
    await keyboard.up('KeyW');
    await sleep(300);
    await shot(`${OUT}/carry-2-walked.png`);
    // A flick upwards, let go in motion.
    const t0 = Date.now();
    for (let i = 1; i <= 16; i++) { await mouse.move(960 + 2 * i, 520 - 18 * i); while (Date.now() - t0 < i * 8) await sleep(1); }
    await mouse.up();
    const thrown = await page.evaluate(() => window.lab.world.thrown);
    const v = thrown ? Math.hypot(thrown.x, thrown.y, thrown.z) : 0;
    claim('thrown away from the visitor', v > 2 && thrown.z < 0 && thrown.y > 0, `${v.toFixed(1)} m/s`);
    await sleep(260);
    await shot(`${OUT}/carry-3-thrown.png`);
    await page.evaluate(() => window.lab.controls.setTool('ball'));
    await mouse.move(1000, 420);
    await mouse.down();
    await sleep(800);
    await shot(`${OUT}/carry-4-ball.png`);
    await mouse.up();
  }

  if (parts.includes('walk')) {
    await reset([-8, 1.9, 6], -1.1, -0.1);
    await page.evaluate(() => window.lab.start());
    await keyboard.down('KeyW');
    await sleep(2600);
    await keyboard.down('ShiftLeft');
    await sleep(1400);
    await keyboard.up('ShiftLeft');
    await keyboard.up('KeyW');
    await sleep(900);
    const rec = await page.evaluate(() => window.lab.stop());
    const way = Math.hypot(rec.at(-1).x - rec[0].x, rec.at(-1).z - rec[0].z);
    // 2.6 s at 1.5 m/s and 1.4 s at 4.5 m/s, less the first steps.
    claim('walked and ran', way > 8 && way < 11.5, `${way.toFixed(2)} m`);
    await page.evaluate(() => { const { controls } = window.lab; const v = controls.saveView(); controls.applyView({ ...v, yaw: v.yaw + Math.PI, pitch: -0.45 }, { duration: 0.8 }); });
    await sleep(1100);
    await shot(`${OUT}/walk-footprints.png`);
  }

  if (parts.includes('lock')) {
    await reset();
    await mouse.move(1500, 460);
    await mouse.dblclick(1500, 200);
    await sleep(300);
    const s = await state();
    claim('double click into the sky captures the mouse', s.locked);
    if (s.locked) {
      const before = s.yaw;
      await mouse.move(1600, 200, { steps: 10 });
      await sleep(200);
      const after = await state();
      claim('then it looks around without a button', after.yaw < before - 0.1, `${((after.yaw - before) * 57.3).toFixed(1)} degrees`);
      claim('the hand is in the middle', after.cursor.x === W / 2 && after.cursor.y === H / 2, `${after.cursor.x}, ${after.cursor.y}`);
      await shot(`${OUT}/lock.png`);
      await keyboard.press('KeyM');
      await sleep(300);
      claim('M releases it', !(await state()).locked);
    }
  }

  if (parts.includes('touch')) {
    await reset([-2.6, 1.7, 1.2], 0, -0.45);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    const touch = (type, ...points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([id, x, y]) => ({ id, x: x * k, y: y * k, radiusX: 10, radiusY: 10, force: 1 })) });
    const yaw = (await state()).yaw;
    await touch('touchStart', [1, 1200, 120]);
    for (let i = 1; i <= 15; i++) { await touch('touchMove', [1, 1200 - 14 * i, 120]); await sleep(8); }
    await touch('touchEnd');
    await sleep(900);
    const looked = await state();
    claim('one finger on the sky looks around', looked.device === 'touch' && looked.yaw < yaw - 0.15, `${((looked.yaw - yaw) * 57.3).toFixed(1)} degrees`);
    await reset([-2.6, 1.7, 1.2], 0, -0.45);
    await sleep(100);
    const at = looked.position;
    await touch('touchStart', [1, 700, 800]);
    await touch('touchStart', [1, 700, 800], [2, 900, 800]);
    // Pushed by 112 px, about as far as the push reaches on this screen: nearly full walking speed.
    for (let i = 1; i <= 12; i++) { await touch('touchMove', [1, 700, 800 - 14 * i], [2, 900, 800 - 14 * i]); await sleep(16); }
    await sleep(700);
    const walked = await state();
    await touch('touchEnd');
    const pace = Math.hypot(walked.velocity.x, walked.velocity.z);
    claim('two fingers walk', walked.position.z < 1.2 - 0.6 && pace > 1.2 && pace < 1.6, `${(walked.position.z - at.z).toFixed(2)} m, ${pace.toFixed(2)} m/s`);
    await sleep(500);
    // Back to where the pebble is in the picture: the walk went past it.
    await reset([-2.6, 1.7, 1.2], 0, -0.45);
    await sleep(300);
    const [x, y] = await onScreen(1);
    await touch('touchStart', [1, x, y]);
    await sleep(60);
    await touch('touchEnd');
    await sleep(900);
    const held = await state();
    claim('a tap takes a pebble', held.carrying === 1);
    await shot(`${OUT}/touch-carry.png`);
    await cdp.detach();
  }

  log(`     update(): ${JSON.stringify(await page.evaluate(() => window.lab.cpu()))}`);
  if (failed) { log(`${failed} claims failed`); process.exitCode = 1; }
};
