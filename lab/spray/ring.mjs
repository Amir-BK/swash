// What spray_surf sees around the outline of one stone, by angle over time.
// --x 5.5 --z -3.6 --seconds 1.5 --skip 3.2 : prints hit (x100) for 16 directions, then details of the strongest.
export default async ({ page, log, args }) => {
  const o = { x: Number(args.x ?? 5.5), z: Number(args.z ?? -3.6), seconds: Number(args.seconds ?? 1.5), skip: Number(args.skip ?? 3.2), every: Number(args.every ?? 4) };
  const out = await page.evaluate(async (o) => {
    const { lab } = window; const { world } = lab; const { device } = world; const n = world.water.size;
    const half = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023; return e === 0 ? s * m * 2 ** -24 : e === 31 ? s * 65504 : s * (1 + m / 1024) * 2 ** (e - 15); };
    const read = async (t) => { const w = t.width, row = w * 8; const b = device.createBuffer({ size: row * w, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }); const e = device.createCommandEncoder(); e.copyTextureToBuffer({ texture: t }, { buffer: b, bytesPerRow: row }, [w, w]); device.queue.submit([e.finish()]); await b.mapAsync(GPUMapMode.READ); const a = b.getMappedRange().slice(0); b.destroy(); return a; };
    const sw = world.solids.texture.width;
    const S = new Uint16Array(await read(world.solids.texture));
    const top = (x, z) => half(S[(Math.floor((z / 72 + 0.5) * sw) * sw + Math.floor((x / 72 + 0.5) * sw)) * 4]);
    const smooth = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
    const frames = Math.round(o.skip * 60); for (let i = 0; i < frames; i++) { lab.frame(1 / 60); if (i % 4 === 3) await device.queue.onSubmittedWorkDone(); }
    const lines = ['dir: 0=+x 4=+z(beach) 8=-x 12=-z(sea)'];
    for (let k = 0; k < (o.seconds * 60) / o.every; k++) {
      for (let i = 0; i < o.every; i++) lab.frame(1 / 60);
      const F = new Uint16Array(await read(world.water.flow)); const H = new Float32Array(await read(world.water.surface));
      const at = (x, z) => Math.floor((z / 72 + 0.5) * n) * n + Math.floor((x / 72 + 0.5) * n);
      const vals = []; let best = [0, ''];
      for (let a = 0; a < 16; a++) {
        const c = Math.cos((a / 16) * 2 * Math.PI), s = Math.sin((a / 16) * 2 * Math.PI);
        let m = 0;
        for (let d = 0.1; d < 1.2; d += 0.03) {
          const x = o.x + c * d, z = o.z + s * d; const i = at(x, z); const [sx, sy] = [H[i * 2], H[i * 2 + 1]];
          if (sy < 0.006 || top(x, z) > sx) continue;
          let px = 0, pz = 0; for (let j = 0; j < 8; j++) { const ox = Math.cos(j * 0.7853982), oz = Math.sin(j * 0.7853982); if (top(x + ox * 0.12, z + oz * 0.12) > sx + 0.03) { px += ox; pz += oz; } }
          const l = Math.hypot(px, pz); if (l < 0.5) continue; px /= l; pz /= l;
          const f = (q) => [half(F[q * 4]), half(F[q * 4 + 1]), half(F[q * 4 + 2]), half(F[q * 4 + 3])];
          const A = f(i), B = f(at(x - px * 0.26, z - pz * 0.26));
          const into = Math.max(A[0] * px + A[1] * pz, B[0] * px + B[1] * pz, 0); const surge = Math.min(Math.max(A[2], B[2]) + 0.6 * Math.min(Math.max(A[3], 0), 1), 1.3);
          const hit = smooth(0.35, 1.5, into) * (0.06 + surge) * smooth(0.006, 0.07, sy);
          m = Math.max(m, hit);
          if (hit > best[0]) best = [hit, `a${a} d${d.toFixed(2)} h${sy.toFixed(3)} z${sx.toFixed(2)} v ${A[0].toFixed(2)},${A[1].toFixed(2)} br${A[2].toFixed(2)} rise${A[3].toFixed(2)} ahead ${B[0].toFixed(2)},${B[1].toFixed(2)} br${B[2].toFixed(2)} into${into.toFixed(2)}`];
        }
        vals.push(String(Math.round(m * 100)).padStart(3));
      }
      lines.push(`${world.time.toFixed(2)} ${vals.join(' ')} | ${best[1]}`);
    }
    return lines;
  }, o);
  for (const l of out) log(l);
};
