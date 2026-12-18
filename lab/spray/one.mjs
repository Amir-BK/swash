// One splash over time. node tools/shot.mjs --url "lab/spray/?swell=0&stones=0" --script lab/spray/one.mjs
//   --size 1280x720 --r 0.075 --u 5 --dist 2.6 --to shots/spray/one.png [--tiles 8] [--zoom 1]
import { writeFile } from 'node:fs/promises';
export default async ({ page, log, args }) => {
  const o = { r: Number(args.r ?? 0.075), u: Number(args.u ?? 5), dist: Number(args.dist ?? 2.6), h: Number(args.h ?? 1.5), side: Number(args.side ?? 0.35), zoom: Number(args.zoom ?? 1), z: Number(args.z ?? -8.5), fov: Number(args.fov ?? 55),
    times: String(args.times ?? '0.034,0.084,0.15,0.234,0.334,0.45,0.6,0.85').split(',').map(Number), cols: Number(args.cols ?? 4) };
  const data = await page.evaluate(async (o) => {
    const { lab } = window;
    const s = lab.sample(0, o.z);
    const level = s.water[0];
    const eye = [0.4, level + o.h, o.z + o.dist];
    lab.look(eye, [0, level + 0.18 + o.u * 0.03, o.z], o.fov);
    for (let i = 0; i < 24; i++) lab.frame(1 / 60);
    lab.throwStone({ x: 0, z: o.z, r: o.r, v: { x: o.side, y: -o.u, z: -0.3 }, above: 0.02 + o.u / 60 });
    const c = lab.scene; const W = document.querySelector('canvas').width, H = document.querySelector('canvas').height;
    const tw = Math.round(W / o.zoom), th = Math.round(H / o.zoom);
    const rows = Math.ceil(o.times.length / o.cols);
    const w = 640, h = Math.round((w * th) / tw);
    lab.sheet(o.cols * w, rows * h);
    let t = -1 / 60; let k = 0;
    while (k < o.times.length) {
      lab.frame(1 / 60);
      t += 1 / 60;
      while (k < o.times.length && t >= o.times[k] - 1e-3) {
        lab.tile((k % o.cols) * w, Math.floor(k / o.cols) * h, w, h, [(W - tw) / 2, (H - th) / 2, tw, th], `${o.r * 200} cm  ${o.u} m/s  t=${t.toFixed(2)} s`);
        k++;
      }
      await lab.world.device.queue.onSubmittedWorkDone();
    }
    void c;
    return { png: lab.sheetData(), alive: lab.alive(), ms: lab.ms(), sample: s };
  }, o);
  await writeFile(args.to ?? 'shots/spray/one.png', Buffer.from(data.png, 'base64'));
  log('saved', args.to, 'alive', data.alive, JSON.stringify(data.sample), JSON.stringify(data.ms));
};
