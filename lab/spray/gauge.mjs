// Time series in front of the stones: depth, speed towards the stone, rise and breaking at some distances.
export default async ({ page, log, args }) => {
  const out = await page.evaluate(async (seconds) => {
    const { lab } = window; const { world } = lab; const { device } = world; const n = world.water.size;
    const half = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023; return e === 0 ? s * m * 2 ** -24 : e === 31 ? s * 65504 : s * (1 + m / 1024) * 2 ** (e - 15); };
    const read = async (t) => { const row = n * 8; const b = device.createBuffer({ size: row * n, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }); const e = device.createCommandEncoder(); e.copyTextureToBuffer({ texture: t }, { buffer: b, bytesPerRow: row }, [n, n]); device.queue.submit([e.finish()]); await b.mapAsync(GPUMapMode.READ); const a = b.getMappedRange().slice(0); b.destroy(); return a; };
    const S = new Uint16Array(await read(world.solids.texture)); const at = (v) => Math.floor((v / 72 + 0.5) * n);
    const stones = [[-3, -5.2], [-7.5, -6.8], [5.5, -3.6], [12.5, -7.5]];
    const edges = stones.map(([x, z]) => { let q = z; while (half(S[(at(q) * n + at(x)) * 4]) > -900 && q > z - 3) q -= 0.02; return [x, q]; });
    const lines = ['edge z ' + edges.map((e) => e[1].toFixed(2)).join(' ')];
    for (let k = 0; k < seconds * 10; k++) {
      world.advance(0.1); await device.queue.onSubmittedWorkDone();
      const F = new Uint16Array(await read(world.water.flow)); const H = new Float32Array(await read(world.water.surface));
      const cells = edges.map(([x, z]) => [0.08, 0.35, 0.8].map((d) => { const i = at(z - d) * n + at(x); return `${half(F[i * 4 + 1]).toFixed(2)}/${half(F[i * 4 + 3]).toFixed(2)}/${half(F[i * 4 + 2]).toFixed(1)}/${H[i * 2 + 1].toFixed(2)}`; }).join(' '));
      lines.push(`${world.time.toFixed(1)} | ${cells.join(' | ')}`);
    }
    return lines;
  }, Number(args.seconds ?? 8));
  for (const l of out) log(l);
};
