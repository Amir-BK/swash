// Statistics of the flow field: how strong are breakers and impacts really?
export default async ({ page, log, args }) => {
  const out = await page.evaluate(async (seconds) => {
    const { lab } = window; const { world } = lab; const { device } = world;
    const n = world.water.size;
    const half = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023; return e === 0 ? s * m * 2 ** -24 : e === 31 ? s * 65504 : s * (1 + m / 1024) * 2 ** (e - 15); };
    const read = async (t, bpp) => {
      const row = Math.ceil((n * bpp) / 256) * 256;
      const b = device.createBuffer({ size: row * n, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const e = device.createCommandEncoder(); e.copyTextureToBuffer({ texture: t }, { buffer: b, bytesPerRow: row }, [n, n]); device.queue.submit([e.finish()]);
      await b.mapAsync(GPUMapMode.READ); const a = b.getMappedRange().slice(0); b.destroy(); return [a, row];
    };
    const lines = [];
    const [sol] = await read(world.solids.texture, 8); const S = new Uint16Array(sol);
    for (let k = 0; k < seconds * 4; k++) {
      world.advance(0.25); await device.queue.onSubmittedWorkDone();
      const F = new Uint16Array((await read(world.water.flow, 8))[0]); const H = new Float32Array((await read(world.water.surface, 8))[0]);
      const dx = 72 / n; const crest = { n: 0, n3: 0, v: 0, vmax: 0, rise: 0 }; const wall = { n: 0, into: [], maxz: 0 };
      const bins = [0, 0, 0, 0, 0, 0];
      for (let y = 8; y < n - 8; y++) for (let x = 8; x < n - 8; x++) {
        const i = (y * n + x) * 4; const z = half(F[i + 2]); const d = H[(y * n + x) * 2 + 1]; if (d < 0.004) continue;
        const u = half(F[i]), w = half(F[i + 1]); const sp = Math.hypot(u, w);
        const lev = H[(y * n + x) * 2]; let px = 0, pz = 0, c = 0;
        for (const [ox, oz] of [[2, 0], [-2, 0], [0, 2], [0, -2], [1, 1], [-1, 1], [1, -1], [-1, -1]]) { if (half(S[((y + oz) * n + x + ox) * 4]) > lev + 0.03) { px += ox; pz += oz; c++; } }
        if (c > 0) { const l = Math.hypot(px, pz) || 1; const into = (u * px + w * pz) / l; wall.n++; if (into > 0.2) wall.into.push(into); wall.maxz = Math.max(wall.maxz, z); continue; }
        if (z > 0.04) { crest.n++; crest.v += sp; crest.vmax = Math.max(crest.vmax, sp); crest.rise = Math.max(crest.rise, half(F[i + 3])); if (z > 0.3) crest.n3++; bins[Math.min(5, Math.floor(sp / 0.5))]++; }
      }
      wall.into.sort((a, b) => b - a);
      lines.push(`t=${world.time.toFixed(2)} crest area ${(crest.n * dx * dx).toFixed(1)} m2 (z>0.3 ${(crest.n3 * dx * dx).toFixed(1)}) v mean ${(crest.v / Math.max(1, crest.n)).toFixed(2)} max ${crest.vmax.toFixed(2)} rise ${crest.rise.toFixed(2)} bins/0.5 ${bins.map((b) => (b * dx * dx).toFixed(1)).join(',')} | wall cells ${wall.n} into>0.2: ${wall.into.length} top ${wall.into.slice(0, 3).map((v) => v.toFixed(2)).join(',')} p90 ${(wall.into[Math.floor(wall.into.length * 0.1)] ?? 0).toFixed(2)} maxz ${wall.maxz.toFixed(2)}`);
    }
    return lines;
  }, Number(args.seconds ?? 5));
  for (const l of out) log(l);
};
