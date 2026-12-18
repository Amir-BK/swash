// Foam that the water solver makes out of splash impulses, per stone size. Prints the peak density and the area above 0.25.
export default async ({ page, log }) => {
  const out = await page.evaluate(async () => {
    const { lab } = window; const { world } = lab; const { device } = world; const n = world.water.size; const dx = 72 / n;
    const half = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023; return e === 0 ? s * m * 2 ** -24 : e === 31 ? s * 65504 : s * (1 + m / 1024) * 2 ** (e - 15); };
    const N = 64; const z0 = -11;
    const patch = async () => {
      const b = device.createBuffer({ size: 512 * N, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }); const e = device.createCommandEncoder();
      const ox = n / 2 - N / 2, oy = Math.floor((z0 / 72 + 0.5) * n) - N / 2;
      e.copyTextureToBuffer({ texture: world.water.foam.read, origin: [ox, oy] }, { buffer: b, bytesPerRow: 512 }, [N, N]); device.queue.submit([e.finish()]); await b.mapAsync(GPUMapMode.READ);
      const d = new Uint16Array(b.getMappedRange().slice(0)); b.destroy(); let max = 0, cells = 0; for (let i = 0; i < N * N; i++) { const v = half(d[i * 4]); max = Math.max(max, v); if (v > 0.25) cells++; } return `${max.toFixed(2)}/${(cells * dx * dx * 1e4).toFixed(0)}cm2`;
    };
    const lines = [];
    const variants = { now: [1, 1, 1], nofoam: [1, 1, 0], more: [1.4, 1.4, 1] };
    for (const [r, u] of [[0.025, 5], [0.075, 5], [0.2, 5], [0.2, 9]]) for (const [name, [kl, kr, kf]] of Object.entries(variants)) {
      const level = lab.sample(0, z0).water[0];
      const plan = lab.stoneSplash({ position: { x: 0, y: level, z: z0 }, velocity: { x: 0, y: -u, z: 0 }, radius: r, depth: 0.8 });
      let due = plan.impulses.map((i) => ({ ...i, lift: i.lift * kl, radial: i.radial * kr, foam: i.foam * kf })); const marks = [0.15, 0.4, 0.8, 1.6, 3]; const res = []; let t = 0;
      while (marks.length) { const enc = device.createCommandEncoder(); for (const i of due) { i.delay -= 1 / 60; if (i.delay <= 0) world.water.addImpulse(i); } due = due.filter((i) => i.delay > 0); world.step(enc, 1 / 60); device.queue.submit([enc.finish()]); t += 1 / 60; if (t >= marks[0]) { marks.shift(); res.push(await patch()); } }
      lines.push(`r ${r} u ${u} ${name.padEnd(14)} ${res.join('  ')}`);
      for (let k = 0; k < 6; k++) { world.advance(2, 1 / 30); await device.queue.onSubmittedWorkDone(); }
    }
    return lines;
  });
  log('density max / area above 0.25 at 0.15, 0.4, 0.8, 1.6, 3 s'); for (const l of out) log(l);
};
