// Colour of the bed at 2, 4, 8 and 18 m and of the open water, against look-targets.md section 8.
//   node tools/shot.mjs --url /lab/underwater/ --size 1280x720 --script lab/underwater/colors.mjs
//     [--sun 10.2,-60] [--depth 2.7] [--clearance 1.1] [--x -12] [--yaw 90] [--pitch -12] [--tint lagoon] [--clarity 0.7] [--name colors]
// Looks along the shore, so the bed keeps its depth. The colours are linear, after the water and
// before exposure; the table compares them with the targets after one common exposure factor.
const TARGET = [[0.157, 0.313, 0.181], [0.094, 0.279, 0.171], [0.043, 0.271, 0.192], [0.015, 0.210, 0.187], [0.010, 0.130, 0.230]];
const LABEL = ['2 m', '4 m', '8 m', '18 m', 'far'];

export default async ({ page, shot, log, args }) => {
  const opt = {
    sun: String(args.sun ?? '10.2,-60').split(',').map(Number),
    depth: Number(args.depth ?? 2.7), clearance: Number(args.clearance ?? 1.1), x: Number(args.x ?? -12),
    yaw: Number(args.yaw ?? 90), pitch: Number(args.pitch ?? -12), tint: args.tint ?? 'lagoon', clarity: Number(args.clarity ?? 0.7),
  };
  const r = await page.evaluate(async (o) => {
    const lab = window.lab;
    lab.setSun(o.sun[0], o.sun[1]);
    lab.optics(o.tint, o.clarity);
    // The line where the sand lies at the wanted depth.
    let z = -10;
    while (z > -35 && lab.bedAt(o.x, z) > -o.depth) z -= 0.05;
    const bed = lab.bedAt(o.x, z);
    lab.set({ x: o.x, y: bed + o.clearance, z, yaw: o.yaw, pitch: o.pitch, roll: 0, fov: 60 });
    lab.post.cut();
    lab.under.cut();
    await lab.run(1.5);
    const along = [];
    for (let i = 0; i <= 18; i++) along.push(+lab.bedAt(o.x + i, z).toFixed(2));
    // Means over boxes in five columns, so the caustics average out as in the fitted model.
    const want = [2, 4, 8, 18];
    const columns = [0.3, 0.4, 0.5, 0.6, 0.7];
    const rows = want.map(() => ({ v: 0, t: 0, c: [0, 0, 0] }));
    for (const u of columns) {
      const best = want.map(() => ({ v: 0, err: 1e9, t: 0 }));
      for (let v = 0.2; v < 0.999; v += 0.002) {
        const t = lab.reach(u, v);
        if (!Number.isFinite(t)) continue;
        const flat = Math.sqrt(Math.max(t * t - o.clearance * o.clearance, 0));
        want.forEach((w, k) => { if (Math.abs(flat - w) < best[k].err) best[k] = { v, err: Math.abs(flat - w), t }; });
      }
      for (let k = 0; k < want.length; k++) {
        const c = await lab.box(u, best[k].v, 31, true);
        rows[k].v += best[k].v / columns.length;
        rows[k].t += best[k].t / columns.length;
        c.forEach((x, i) => { rows[k].c[i] += x / columns.length; });
      }
    }
    rows.forEach((r) => { r.v = +r.v.toFixed(3); r.t = +r.t.toFixed(2); r.c = r.c.map((x) => +x.toPrecision(4)); });
    const tan = Math.tan((30 * Math.PI) / 180);
    const horizon = 0.5 - (0.5 * Math.tan((-o.pitch * Math.PI) / 180)) / tan;
    rows.push({ v: +(horizon - 0.02).toFixed(3), t: Infinity, c: await lab.box(0.5, horizon - 0.02, 31, true) });
    return { z: +z.toFixed(2), bed: +bed.toFixed(2), along, rows, optics: lab.under.optics, state: lab.state() };
  }, opt);
  // One exposure for all rows: the geometric mean of target over measured.
  let sum = 0;
  let n = 0;
  r.rows.forEach((row, i) => row.c.forEach((c, k) => { sum += Math.log(TARGET[i][k] / Math.max(c, 1e-6)); n++; }));
  const s = Math.exp(sum / n);
  let err = 0;
  const lines = r.rows.map((row, i) => {
    const m = row.c.map((c) => c * s);
    m.forEach((c, k) => { err += Math.log(Math.max(c, 1e-6) / TARGET[i][k]) ** 2; });
    const f = (a) => a.map((x) => x.toFixed(3)).join(' ');
    return `${LABEL[i].padEnd(5)} v ${row.v} path ${row.t} m: ${f(m)}  target ${f(TARGET[i])}  r/g ${(m[0] / m[1]).toFixed(3)} vs ${(TARGET[i][0] / TARGET[i][1]).toFixed(3)}  b/g ${(m[2] / m[1]).toFixed(3)} vs ${(TARGET[i][2] / TARGET[i][1]).toFixed(3)}`;
  });
  log('setup', JSON.stringify({ ...opt, z: r.z, bed: r.bed, along: r.along, optics: r.optics, state: r.state }));
  log('exposure', s.toFixed(3), 'rms log error', Math.sqrt(err / n).toFixed(3));
  for (const l of lines) log(l);
  log('raw', JSON.stringify(r.rows.map((row) => row.c)));
  await shot(`shots/underwater/${args.name ?? 'colors'}.png`);
};
