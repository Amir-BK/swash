// Values along a line towards the beach: --x -0.6 --from -6 --to -3 --skip 3.5 [--n 30]
export default async ({ page, log, args }) => {
  const o = { x: Number(args.x ?? -0.6), a: Number(args.from ?? -6), b: Number(args.to ?? -3), skip: Number(args.skip ?? 3.5), n: Number(args.n ?? 36) };
  const out = await page.evaluate(async (o) => {
    const { lab } = window; const { world } = lab; const { device } = world; const n = world.water.size;
    const half = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023; return e === 0 ? s * m * 2 ** -24 : e === 31 ? s * 65504 : s * (1 + m / 1024) * 2 ** (e - 15); };
    const read = async (t) => { const w = t.width, row = w * 8; const b = device.createBuffer({ size: row * w, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }); const e = device.createCommandEncoder(); e.copyTextureToBuffer({ texture: t }, { buffer: b, bytesPerRow: row }, [w, w]); device.queue.submit([e.finish()]); await b.mapAsync(GPUMapMode.READ); const a = b.getMappedRange().slice(0); b.destroy(); return a; };
    for (let i = 0; i < Math.round(o.skip * 60); i++) { lab.frame(1 / 60); if (i % 4 === 3) await device.queue.onSubmittedWorkDone(); }
    const F = new Uint16Array(await read(world.water.flow)); const H = new Float32Array(await read(world.water.surface));
    const lines = [];
    for (let k = 0; k < o.n; k++) { const z = o.a + ((o.b - o.a) * k) / (o.n - 1); const i = Math.floor((z / 72 + 0.5) * n) * n + Math.floor((o.x / 72 + 0.5) * n); lines.push(`z ${z.toFixed(2)} level ${H[i * 2].toFixed(3)} h ${H[i * 2 + 1].toFixed(3)} v ${half(F[i * 4]).toFixed(2)},${half(F[i * 4 + 1]).toFixed(2)} breaking ${half(F[i * 4 + 2]).toFixed(2)} rise ${half(F[i * 4 + 3]).toFixed(2)}`); }
    return lines;
  }, o);
  for (const l of out) log(l);
};
