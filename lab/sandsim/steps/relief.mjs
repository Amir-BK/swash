/**
 * Regression check: what a tool does to the sand reaches the drawn sand near the visitor, once.
 *
 *   node tools/shot.mjs --url lab/sandsim/ --size 640x360 --script lab/sandsim/steps/relief.mjs
 *
 * Run it whenever src/sim/sand changes. A failed claim sets the exit code to 1.
 *
 * Near the visitor the sand is drawn as the main grid (a cubic B-spline) plus the fine relief. Each step
 * refine (src/sim/sand/detail.wgsl) adds the shape of every tool operation to the relief and takes away the
 * share the main grid got. On Chrome's D3D12 path (December 2026) sandsim_opDelta called straight from
 * refine's loop over the operations returned 0: the relief only took away, and no hole, heap, hollow, print
 * or groove was drawn, without any error. Here a heap, a hollow, a dig, a pour and a firm lump each land
 * on the upper beach in the middle of the relief window and the real kernels run. The drawn sand at the centre must change by the
 * operation's own height, main grid plus relief by its volume, and the shape must still be there half a
 * second later.
 * The log also says whether the driver still gets the plain call wrong (note at sandsim_opDelta, shapes.wgsl).
 */
export default async ({ page, log }) => {
  const result = await page.evaluate(async () => {
    const L = window.lab;
    const { sand, checks, device } = L;
    const tools = sand.tools;
    const read = async (buffer, bytes) => {
      const copy = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const e = device.createCommandEncoder();
      e.copyBufferToBuffer(buffer, 0, copy, 0, bytes);
      device.queue.submit([e.finish()]);
      await copy.mapAsync(GPUMapMode.READ);
      const out = new Float32Array(copy.getMappedRange().slice(0));
      copy.unmap();
      copy.destroy();
      return out;
    };
    // The sum over the operations in the uniform right now at p, from a loop as refine runs it: the call that
    // came back as 0, and the one refine makes now.
    const probe = async (x, z, call) => {
      const { Kernel } = await import('/src/gpu/kernel.ts');
      const src = (u) => import(/* @vite-ignore */ u).then((m) => m.default);
      const [noise, common, shapes] = await Promise.all(['/src/shaders/noise.wgsl?raw', '/src/sim/sand/common.wgsl?raw', '/src/sim/sand/shapes.wgsl?raw'].map(src));
      const code = `${tools.uniform.wgsl}
@group(0) @binding(0) var<uniform> O: SandTools;
@group(0) @binding(1) var<storage, read> feel: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> res: array<f32>;
${noise}${common}${shapes}
@compute @workgroup_size(1) fn main() {
  let p = vec2f(${x.toFixed(6)}, ${z.toFixed(6)});
  var tool = 0.0;
  for (var k = 0u; k < O.count; k++) {
    if (sandsim_opDistance(k, p) > O.item[3u * k + 1u].w) { continue; }
    let change = ${call};
    tool += change;
  }
  res[0] = tool;
}`;
      const k = new Kernel(device, { label: 'check.relief.probe', code, entry: 'main' });
      const res = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const e = device.createCommandEncoder();
      const pass = e.beginComputePass();
      k.dispatch(pass, k.group({ O: tools.uniform, feel: sand.feel, res }), 1);
      pass.end();
      device.queue.submit([e.finish()]);
      const v = (await read(res, 16))[0];
      res.destroy();
      return v;
    };

    // Volume of sandsim_mound with radius 1 and height 1, see Tools.ts.
    const UNIT = (Math.PI / 3) * (1 + 1.5 / 4) * (1 + (0.12 * 0.12 + 0.07 * 0.07) / 2);
    const cases = [
      { name: 'heap', frames: 1, apply: (x, z) => sand.mound({ x, z, radius: 0.15, volume: 1.2e-3, moisture: 0.3, seed: 1 }), height: () => 1.2e-3 / (UNIT * 0.15 ** 2), litres: 1.2 },
      { name: 'hollow', frames: 1, apply: (x, z) => sand.mound({ x, z, radius: 0.2, volume: -1.2e-3, seed: 2 }), height: () => -1.2e-3 / (UNIT * 0.2 ** 2), litres: -1.2 },
      // The spade takes digVolume (src/sim/sand/law.ts) down to a level the touch pass finds (feel[3]); its spoil is not laid here.
      { name: 'dig', frames: 1, apply: (x, z) => sand.brush({ mode: 'dig', x, z, radius: 0.16, strength: 0.42 }), height: (gain, feel, ground) => Math.min(feel[3] - ground, 0), litres: (-0.42 * 1.5 * 0.16 ** 2 / 60) * 1000 },
      { name: 'lump', frames: 1, apply: (x, z) => sand.lump({ x, z, radius: 0.1, volume: 1.5e-3, packing: 0.6, moisture: 0.3 }), height: () => (1.5 * 1.5e-3) / (Math.PI * 0.1 ** 2), litres: 1.5 },
      // Poured sand fills up to a heap whose top the touch pass finds (feel[3]); at the centre of the stream it stands there.
      { name: 'pour', frames: 20, apply: (x, z) => sand.brush({ mode: 'pour', x, z, radius: 0.2, strength: 0.15 }), height: (gain, feel, ground) => Math.max(feel[3] - ground, 0), litres: ((0.15 * Math.PI * 0.04) / 3) * (20 / 60) * 1000 },
    ];
    const texel = sand.detail.size / sand.detail.texels;
    // The upper beach, a metre clear of stones and pebbles.
    const clear = (x, z) => L.stones.every((s) => Math.hypot(s.at.x - x, s.at.z - z) > Math.max(s.axes.x, s.axes.z) + 1)
      && L.pebbles.every((p) => Math.hypot(p.x - x, p.z - z) > 1);
    const spots = [];
    for (const x of [-3.2, -1.6, 0, 1.6, 3.2, 4.8, -4.8, 6.4]) {
      const z = await checks.find(0.45, x);
      if (z < 8 && clear(x, z)) spots.push([x, z]);
    }
    if (spots.length < cases.length) throw new Error(`relief check: only ${spots.length} clear spots`);
    const rows = [];
    let fault = null;
    for (const c of cases) {
      [c.x, c.z] = spots.shift();
      const z = c.z;
      await checks.look(c.x, z);
      // The dig reaches 1.2 radius plus 0.65 m in the worst case (Tools.ts), the main grid's share two cells more.
      const box = [c.x - 0.7, z - 0.7, c.x + 0.7, z + 0.7];
      const before = await checks.take(box);
      let n = 0;
      L.onStep(() => { if (n++ < c.frames) c.apply(c.x, z); });
      await L.advance(c.frames / 60);
      L.onStep(null);
      // What the tool met: moisture, looseness, gain, toes.
      const feel = await read(sand.feel, 16);
      const gain = feel[2];
      const ground = before.height(c.x, z);
      if (c.name === 'heap') {
        try {
          fault = { plain: await probe(c.x, z, 'sandsim_opDelta(k, p, feel[k], 0.0)'), cell: await probe(c.x, z, `sandsim_opCell(k, p, ${texel.toFixed(9)}, feel[k], 0.0)`), own: c.height(gain, feel, ground) };
        } catch (e) { fault = { error: String(e.message ?? e) }; }
      }
      const first = await checks.take(box);
      await L.advance(0.5);
      const later = await checks.take(box);
      let moved = 0;
      for (let v = box[1]; v <= box[3]; v += texel) for (let u = box[0]; u <= box[2]; u += texel) moved += Math.abs(later.height(u, v) - before.height(u, v));
      const cm = (v) => +(v * 100).toFixed(3);
      rows.push({
        name: c.name, x: c.x, z: +z.toFixed(2), gain: +gain.toFixed(3), ownCm: cm(c.height(gain, feel, ground)),
        drawnCm: cm(first.height(c.x, z) - before.height(c.x, z)), mainCm: cm(first.spline(c.x, z) - before.spline(c.x, z)),
        laterCm: cm(later.height(c.x, z) - before.height(c.x, z)),
        litres: +(later.volume(box).total - before.volume(box).total).toFixed(4), ownLitres: +c.litres.toFixed(4), movedLitres: +((moved * texel * texel * 1000) / 2).toFixed(4),
      });
    }
    return { rows, fault };
  });

  let failed = 0;
  const claim = (what, good, detail) => { if (!good) failed++; log(`${good ? 'ok  ' : 'FAIL'} ${what}: ${detail}`); };
  for (const r of result.rows) {
    log(`     ${r.name} at (${r.x}, ${r.z}), gain ${r.gain}: own ${r.ownCm} cm; drawn ${r.drawnCm} (main grid ${r.mainCm}), after 0.5 s ${r.laterCm}; ${r.litres} L of ${r.ownLitres} (moved ${r.movedLitres})`);
    claim(`${r.name}: the drawn sand at the centre changes by the operation's own height (6 %)`, Math.abs(r.drawnCm - r.ownCm) <= 0.06 * Math.abs(r.ownCm), `${r.drawnCm} of ${r.ownCm} cm`);
    claim(`${r.name}: still there after 0.5 s (15 %)`, Math.abs(r.laterCm - r.ownCm) <= 0.15 * Math.abs(r.ownCm), `${r.laterCm} of ${r.ownCm} cm`);
    claim(`${r.name}: main grid plus relief gain the operation's volume`, Math.abs(r.litres - r.ownLitres) <= 0.02 * Math.abs(r.ownLitres) + 0.03 * r.movedLitres + 0.005, `${r.litres} of ${r.ownLitres} L`);
  }
  const f = result.fault;
  if (f?.error) log(`     probe failed: ${f.error}`);
  else if (f) {
    const wrong = Math.abs(f.plain - f.own) > 0.05 * Math.abs(f.own);
    log(`     sandsim_opDelta straight from a loop over the operations gives ${(f.plain * 100).toFixed(3)} cm at the heap's centre, through sandsim_opCell ${(f.cell * 100).toFixed(3)}, own height ${(f.own * 100).toFixed(3)}: ${wrong ? 'the driver still gets the plain call wrong, keep sandsim_opCell in refine' : 'the driver gets the plain call right now'}`);
  }
  log(failed ? `${failed} claim(s) failed` : 'all claims held');
  if (failed) process.exitCode = 1;
};
