/**
 * Swash statistics along beach transects, to compare with docs/notes/look-targets.md.
 *   node tools/shot.mjs --url "lab/water/?n=1024&stones=0" --script lab/water/swash.mjs [--height 0.45 --period 7 --seconds 90]
 * Prints run-up range, front speeds and arrival intervals per transect.
 */
export default async ({ page, log, args }) => {
  const opt = { height: Number(args.height ?? 0.34), period: Number(args.period ?? 5.6), seconds: Number(args.seconds ?? 80), warm: Number(args.warm ?? 25) };
  const r = await page.evaluate(async (o) => {
    const { water, sand, swell, advance } = window.lab;
    const N = water.size;
    const device = water.device;
    swell.set({ height: o.height, period: o.period });
    await advance(o.warm);
    const xs = [-9, -6, -3, 0, 3, 6, 9];
    const dt = 0.1;
    const track = xs.map(() => []);
    const vert = xs.map(() => []);
    const buf = device.createBuffer({ size: 256 * N * xs.length, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    for (let t = 0; t < o.seconds; t += dt) {
      for (let s = 0; s < 6; s++) {
        const enc = device.createCommandEncoder();
        water.step(enc, dt / 6);
        sand.step(enc, dt / 6, { water: water.textures, solids: window.lab.solids });
        device.queue.submit([enc.finish()]);
      }
      const enc = device.createCommandEncoder();
      xs.forEach((x, i) => enc.copyTextureToBuffer(
        { texture: water.state.read, origin: [Math.round((x / 72 + 0.5) * N), 0] }, { buffer: buf, offset: 256 * N * i, bytesPerRow: 256 }, [1, N]));
      device.queue.submit([enc.finish()]);
      await buf.mapAsync(GPUMapMode.READ);
      const f = new Float32Array(buf.getMappedRange());
      xs.forEach((x, i) => {
        let j = 0;
        // Walk from the open sea until the first dry gap.
        while (j < N && f[(i * N + j) * 64] > 0.003) j++;
        track[i].push(((j + 0.5) / N - 0.5) * 72);
        vert[i].push(f[(i * N + Math.max(j - 1, 0)) * 64 + 3]);
      });
      buf.unmap();
    }
    return { xs, track, vert, dt };
  }, opt);
  const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
  log(`swell height ${opt.height} m, period ${opt.period} s`);
  for (let i = 0; i < r.xs.length; i++) {
    const z = r.track[i];
    const lo = q(z, 0.05), hi = q(z, 0.95), mid = (lo + hi) / 2;
    const arrivals = [];
    let up = 0, down = 0;
    for (let k = 3; k < z.length; k++) {
      const v = (z[k] - z[k - 3]) / (3 * r.dt);
      up = Math.max(up, v);
      down = Math.min(down, v);
      if (z[k - 1] < mid && z[k] >= mid && (!arrivals.length || k * r.dt - arrivals.at(-1) > 1.2)) arrivals.push(k * r.dt);
    }
    const gaps = arrivals.slice(1).map((a, k) => a - arrivals[k]);
    const excursions = [];
    for (let k = 1; k < arrivals.length; k++) {
      const seg = z.slice(Math.round(arrivals[k - 1] / r.dt), Math.round(arrivals[k] / r.dt));
      excursions.push(Math.max(...seg) - Math.min(...seg));
    }
    log(`x=${String(r.xs[i]).padStart(3)}  range ${(hi - lo).toFixed(2)} m (z ${lo.toFixed(2)} .. ${hi.toFixed(2)}), highest bed ${q(r.vert[i], 0.98).toFixed(2)} m, excursion median ${q(excursions, 0.5)?.toFixed(2)} max ${Math.max(...excursions).toFixed(2)} m, interval median ${q(gaps, 0.5)?.toFixed(1)} s, up ${up.toFixed(1)} m/s, down ${down.toFixed(1)} m/s`);
  }
};
