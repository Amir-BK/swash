/**
 * Diagnosis for rock-wall.mjs: where a wall of sand beside a thrown body comes from.
 *
 *   SWASH_SLOTS=1 node tools/shot.mjs --url "/?quality=high" --size 1280x720 --script lab/sandsim/steps/rock-diag.mjs --dir shots/rock-diag
 *
 * The boulder of rock-wall.mjs (1.6 m, god mode) is thrown onto dry sand at (3, 7) towards +z. 0.25, 1.25 and 2.75 s
 * after it hits, the sand is read back cell by cell along four sections from its centre (+z is the side it ploughed
 * towards): main grid, its B-spline, the drawn sand (with the fine relief), both underside maps, the hull of the body
 * from above and below, moisture, packing, cohesion (sandsim_cohesion) and the transit of both buffers. Also, on the
 * 24 rays of rock-wall.mjs, every 1 cm step steeper than 45 degrees with the state of its cell, and every crater and
 * every heap a tool laid down meanwhile (the sand a crater throws out lands as heaps). Writes diag-<time>.json and
 * diag-thrown.json to --dir. One GPU run of about a minute, alone (SWASH_SLOTS=1).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
export default async ({ page, log, args }) => {
  const dir = resolve(String(args.dir ?? 'shots/rock-diag')) + '/';
  await mkdir(dir, { recursive: true });
  const gpu = await page.evaluate(() => { const i = window.swash.app.gpu.info; return [i.vendor, i.architecture, i.description].join(' | '); });
  log('gpu:', gpu);
  if (/swiftshader|llvmpipe|basic render|software/i.test(gpu)) throw new Error('software renderer, stopping');
  const ev = (code) => page.evaluate(code);
  await ev(`swash.advance(8, 1)`);
  await page.evaluate(async () => {
    window.__checks = await import('/lab/sandsim/checks.ts');
    const half = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023; return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15); };
    const layout = { r32float: [1, 4, false], rg32float: [2, 4, false], rgba32float: [4, 4, false], rgba16float: [4, 2, true], rg16float: [2, 2, true], r16float: [1, 2, true] };
    // A rectangle of a texture as floats, all channels.
    window.__rect = async (texture, x, y, w, h) => {
      const device = window.swash.app.gpu.device;
      const [ch, size, isHalf] = layout[texture.format];
      const row = Math.ceil((w * ch * size) / 256) * 256;
      const buffer = device.createBuffer({ size: row * h, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const enc = device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture, origin: { x, y } }, { buffer, bytesPerRow: row }, [w, h]);
      device.queue.submit([enc.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const m = buffer.getMappedRange();
      const out = [];
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
        const v = [];
        for (let c = 0; c < ch; c++) {
          const at = j * row + (i * ch + c) * size;
          v.push(isHalf ? half(new DataView(m).getUint16(at, true)) : new DataView(m).getFloat32(at, true));
        }
        out.push(v);
      }
      buffer.unmap(); buffer.destroy();
      return out;
    };
    window.__buf = async (src, offset, bytes) => {
      const device = window.swash.app.gpu.device;
      const buffer = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(src, offset, buffer, 0, bytes);
      device.queue.submit([enc.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const v = new Int32Array(buffer.getMappedRange().slice(0));
      buffer.unmap(); buffer.destroy();
      return v;
    };
  });

  const x0 = 3, z0 = 7, land = 1;
  await ev(`swash.look([${x0 + 3}, 3.7, ${z0 - 2}], [${x0}, 1.1, ${z0 + 1}], 55)`);
  await ev(`swash.advance(0.5, 2)`);
  await page.evaluate(async ({ x0, z0 }) => {
    const app = window.swash.app;
    window.__before = await window.__checks.Surface.take({ device: app.gpu.device, sand: app.world.sand }, [x0 - 3, z0 - 3, x0 + 3, z0 + 6]);
  }, { x0, z0 });
  // Every crater and every mound laid down from now on.
  await page.evaluate(() => {
    const ph = window.swash.app.physics;
    const sand = ph.simulation.sand;
    window.__mounds = []; window.__craters = [];
    const mound = sand.mound.bind(sand);
    sand.mound = (o) => { window.__mounds.push({ x: +o.x.toFixed(2), z: +o.z.toFixed(2), r: +o.radius.toFixed(3), v: +(o.volume * 1000).toFixed(2), m: o.moisture === undefined ? null : +o.moisture.toFixed(2) }); return mound(o); };
    const out = ph.throwOut.bind(ph);
    ph.throwOut = (c) => { window.__craters.push(JSON.parse(JSON.stringify(c))); return out(c); };
  });
  const id = await page.evaluate(({ x0, z0, land }) => {
    const s = window.__before.spline(x0, z0);
    return window.swash.drop(x0, s + 2.2 + 1.6 * 0.4, z0 - land, 1.6, 0, -1.5, land * 5.5);
  }, { x0, z0, land });
  let s = await ev(`swash.body(${id})`);
  let t = 0;
  for (; t < 3 && s.load < 1; t += 0.05) { await ev(`swash.play(0.05)`); s = await ev(`swash.body(${id})`); }
  log('hit after', t.toFixed(2), JSON.stringify(s.position));

  // Sections from the centre of the body outward, one sample per main cell, in four directions.
  const section = async (label) => {
    const out = await page.evaluate(async ({ id }) => {
      const app = window.swash.app;
      const sand = app.world.sand;
      const device = app.gpu.device;
      const b = app.physics.bodyState(id);
      const p = b.position, r = b.radius;
      const n = sand.size, dx = 72 / n, cellOf = (v) => Math.floor((v / 72 + 0.5) * n);
      const reach = r + 1.0;
      const surf = await window.__checks.Surface.take({ device, sand }, [p.x - reach - 0.1, p.z - reach - 0.1, p.x + reach + 0.1, p.z + reach + 0.1]);
      const i0 = cellOf(p.x - reach) - 1, j0 = cellOf(p.z - reach) - 1, w = cellOf(p.x + reach) + 2 - i0, h = cellOf(p.z + reach) + 2 - j0;
      const state = await window.__rect(sand.state.read, i0, j0, w, h);
      const bodies = sand.bodies;
      const wideN = bodies.wide.width, wi = (v) => Math.floor((v / 72 + 0.5) * wideN);
      const wide = await window.__rect(bodies.wide, wi(p.x - reach) - 1, wi(p.z - reach) - 1, wi(p.x + reach) + 2 - (wi(p.x - reach) - 1), wi(p.z + reach) + 2 - (wi(p.z - reach) - 1));
      const wideW = wi(p.x + reach) + 2 - (wi(p.x - reach) - 1);
      const on = sand.origin.width, oi = (v) => Math.floor((v / 72 + 0.5) * on);
      const o0x = oi(p.x - reach) - 1, o0z = oi(p.z - reach) - 1, ow = oi(p.x + reach) + 2 - o0x, oh = oi(p.z + reach) + 2 - o0z;
      const origin = await window.__rect(sand.origin, o0x, o0z, ow, oh);
      const win = sand.detail.window, mapped = sand.detail.mapped, fineN = bodies.fine.width;
      const fi = (v, c) => Math.floor(((v - c) / mapped + 0.5) * fineN);
      const f0x = Math.max(0, fi(p.x - reach, win[0]) - 1), f0z = Math.max(0, fi(p.z - reach, win[1]) - 1);
      const fw = Math.min(fineN, fi(p.x + reach, win[0]) + 2) - f0x, fh = Math.min(fineN, fi(p.z + reach, win[1]) + 2) - f0z;
      const fineRect = fw > 0 && fh > 0 ? await window.__rect(bodies.fine, f0x, f0z, fw, fh) : [];
      const ex = await Promise.all(sand.excess.map((buf) => window.__buf(buf, 0, buf.size)));
      const W = Math.round(Math.sqrt(sand.excess[0].size / 4));
      const rows = {};
      // Cohesion in Pa as sandsim_cohesion in common.wgsl.
      const ss = (a, b, x) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
      const coh = (m, w) => 1000 * ss(0.03, 0.2, m) * (w >= 0 ? 1 - 0.7 * Math.min(w, 1) : 1 + 1.5 * Math.min(-w, 1));
      // 24 rays at visible sand: every 1 cm step steeper than 45 degrees, with the state of its main cell.
      const steep = [];
      for (let k = 0; k < 24; k++) {
        const a = (k / 24) * 2 * Math.PI, ux = Math.cos(a), uz = Math.sin(a);
        let prev = null, first = null, run = [];
        for (let d = 0; d <= reach - 0.05; d += 0.01) {
          const x = p.x + ux * d, z = p.z + uz * d;
          const hh = surf.height(x, z);
          const hit = app.physics.castBody({ x, y: hh + 4, z }, { x: 0, y: -1, z: 0 }, 4.05);
          if (hit && hit.body === id) { prev = null; continue; }
          if (first === null) first = d;
          if (prev !== null && d - first > 0.015 && Math.abs(hh - prev) / 0.01 > 1) {
            const ci = cellOf(x), cj = cellOf(z);
            const st = state[(cj - j0) * w + (ci - i0)];
            const fu = fi(x, win[0]) - f0x, fv = fi(z, win[1]) - f0z;
            run.push([+d.toFixed(2), +((hh - window.__before.height(x, z)) * 100).toFixed(1), +((surf.cellValue(ci, cj) - window.__before.height(x, z)) * 100).toFixed(1), +st[0].toFixed(2), +st[3].toFixed(2), Math.round(coh(st[0], st[3]))]);
          }
          prev = hh;
        }
        if (run.length) steep.push({ deg: Math.round((a * 180) / Math.PI), n: run.length, from: run[0], to: run[run.length - 1], mid: run[Math.floor(run.length / 2)] });
      }
      for (const [name, dxz] of [['+z', [0, 1]], ['+x', [1, 0]], ['-x', [-1, 0]], ['-z', [0, -1]]]) {
        const list = [];
        for (let d = 0; d <= reach; d += dx) {
          const x = p.x + dxz[0] * d, z = p.z + dxz[1] * d;
          const ci = cellOf(x), cj = cellOf(z);
          const st = state[(cj - j0) * w + (ci - i0)];
          const wv = wide[(wi(z) - (wi(p.z - reach) - 1)) * wideW + (wi(x) - (wi(p.x - reach) - 1))];
          const o = origin[(oi(z) - o0z) * ow + (oi(x) - o0x)][0];
          const fu = fi(x, win[0]) - f0x, fv = fi(z, win[1]) - f0z;
          const fine = fu >= 0 && fv >= 0 && fu < fw && fv < fh ? fineRect[fv * fw + fu][0] : null;
          const slot = (cj & (W - 1)) * W + (ci & (W - 1));
          const top = app.physics.castBody({ x, y: p.y + 3, z }, { x: 0, y: -1, z: 0 }, 6);
          const bottom = app.physics.castBody({ x, y: p.y - 3, z }, { x: 0, y: 1, z: 0 }, 6);
          const mainH = surf.cellValue(ci, cj);
          const vis = surf.height(x, z);
          const f = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : +(v * 100).toFixed(1));
          list.push({
            d: +d.toFixed(3),
            before: f(window.__before.height(x, z) - o), main: f(mainH - o), spline: f(surf.spline(x, z) - o), vis: f(vis - o),
            roofWide: wv && Math.min(wv[0], wv[1]) < 500 ? f(Math.min(wv[0], wv[1])) : null, moving: wv && wv[1] < 500 ? 1 : 0,
            roofFine: fine !== null && fine < 500 ? f(fine) : null,
            rockTop: top && top.body === id ? f(top.point.y - o) : null, rockBottom: bottom && bottom.body === id ? f(bottom.point.y - o) : null,
            wet: +st[0].toFixed(2), w: +st[3].toFixed(2), c: Math.round(coh(st[0], st[3])), ex0: +(ex[0][slot] / 16777216 * 1000).toFixed(1), ex1: +(ex[1][slot] / 16777216 * 1000).toFixed(1),
          });
        }
        rows[name] = list;
      }
      return { p, r, dx, window: [...win], rows, steep, movers: bodies.moverCount, mounds: window.__mounds.length };
    }, { id });
    await writeFile(dir + `diag-${label}.json`, JSON.stringify(out));
    // A compact print of the +z section (the side it ploughed towards) and the steepest visible step per section.
    log(`== ${label}: p ${JSON.stringify(out.p)} r ${out.r.toFixed(2)} movers ${out.movers} mounds so far ${out.mounds} window ${out.window.map((v) => v.toFixed(1))}`);
    log(`-- steep (>45 deg) per ray: deg, 1-cm steps, [d m, visible cm, main cm, wet, w, c Pa] at first/middle/last`);
    for (const s of out.steep) log(JSON.stringify(s));
    for (const [name, list] of Object.entries(out.rows)) {
      log(`-- ${name} (cm over the undisturbed beach; roof: underside map; rock: physics hull)`);
      for (const c of list) if (c.d > out.r * 0.5 && c.d < out.r + 0.6) log(JSON.stringify(c));
    }
  };
  await ev(`swash.play(0.25)`);
  await section('t025');
  await ev(`swash.play(1.0)`);
  await section('t125');
  await ev(`swash.play(1.5)`);
  s = await ev(`swash.body(${id})`);
  log('rest', JSON.stringify({ p: s.position, sink: s.sink, asleep: s.asleep }));
  await section('t275');
  const thrown = await page.evaluate(() => ({ craters: window.__craters, mounds: window.__mounds }));
  log('craters', JSON.stringify(thrown.craters));
  log('mounds (x, z, radius m, litres, moisture)', JSON.stringify(thrown.mounds));
  await writeFile(dir + 'diag-thrown.json', JSON.stringify(thrown));
};
