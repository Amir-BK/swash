// Drips from a lifted stone, thrown sand and drops on dry sand. --what drip|dig|hit|specks --to file
import { writeFile } from 'node:fs/promises';
export default async ({ page, log, args }) => {
  const o = { what: args.what ?? 'drip', cols: Number(args.cols ?? 4), zoom: Number(args.zoom ?? 1), tw: Number(args.tw ?? 640), times: String(args.times ?? '0.1,0.25,0.4,0.6,0.8,1.1,1.5,2').split(',').map(Number), az: Number(args.az ?? NaN), r: Number(args.r ?? 0.14), shot: args.shot === 'true', z: Number(args.z ?? 1.6), up: Number(args.up ?? 0.8), speed: Number(args.speed ?? 2.2), every: Number(args.every ?? 0.5), until: Number(args.until ?? 0.8), cam: Number(args.cam ?? 201), toward: Number(args.toward ?? 231), pitch: Number(args.pitch ?? 45), dist: Number(args.dist ?? 1.5) };
  const data = await page.evaluate(async (o) => {
    const { lab } = window; const { device } = lab.world;
    const canvas = document.querySelector('canvas'); const W = canvas.width, H = canvas.height;
    const cw = W / o.zoom, ch = H / o.zoom, th = Math.round((o.tw * ch) / cw);
    lab.sheet(o.cols * o.tw, Math.ceil(o.times.length / o.cols) * th);
    let each = () => {};
    const run = async (s) => { for (let i = 0; i < Math.round(s * 60); i++) { lab.frame(1 / 60); if (i % 6 === 5) await device.queue.onSubmittedWorkDone(); } };
    if (o.what === 'drip') {
      const z = -8.5, level = lab.sample(0, z).water[0];
      lab.look([0.5, level + 0.75, z + 1.7], [0, level + 0.35, z], 45);
      await run(0.4);
      lab.throwStone({ x: 0, z, r: o.r, v: { x: 0, y: 0, z: 0 }, above: -0.1, depth: 5 });
      const s = lab.flying().at(-1); s.v.y = 0; s.hand = true; s.p.y = level - 0.5 * o.r;
      let since = -1;
      each = (dt) => {
        const v = s.p.y < level + 0.55 ? 1.1 : 0; s.v = { x: 0, y: v, z: 0 }; s.p.y += v * dt;
        if (since < 0 && s.p.y - 0.75 * o.r > level) { since = 0; if (o.shot) lab.burst({ kind: 'drip', position: { x: 0, y: s.p.y - 0.6 * o.r, z }, direction: { x: 0, y: -1, z: 0 }, speed: 0.31, spread: 0.3, count: Math.round(70 * (o.r / 0.12) ** 2), size: 0.0022, radius: 0.8 * o.r }); }
        if (since >= 0) { since += dt; if (!o.shot) { const b = lab.dripBurst({ x: s.p.x, y: s.p.y - 0.62 * o.r, z }, s.v, 0.8 * o.r, since, dt); if (b) lab.burst(b); } }
      };
    } else if (o.what === 'dig') {
      // One scoop of a 17 cm shovel every `every` seconds, thrown aside:
      // seen from above with the sun ahead and to the right, thrown towards the sun (azimuths in degrees).
      const z = o.z, g = lab.sample(0, z).ground, rad = Math.PI / 180;
      const f = [Math.cos(o.cam * rad), Math.sin(o.cam * rad)], w = [Math.cos(o.toward * rad), Math.sin(o.toward * rad)];
      const aim = [0.25 * w[0], g + 0.1, z + 0.25 * w[1]];
      const back = o.dist * Math.cos(o.pitch * rad), high = o.dist * Math.sin(o.pitch * rad);
      lab.look([aim[0] - back * f[0], aim[1] + high, aim[2] - back * f[1]], aim, 50); await run(0.4);
      let t = 0, next = 0;
      const up = o.up, side = Math.sqrt(1 - up * up);
      each = (dt) => { t += dt; if (t >= next - 1e-6 && t < o.until) { next += o.every; lab.burst({ kind: 'sand', position: { x: 0, y: g + 0.03, z }, direction: { x: side * w[0], y: up, z: side * w[1] }, speed: o.speed, spread: 0.6, count: 22, size: 0.0006, radius: 0.102 }); } };
    } else if (o.what === 'hit') {
      const z = 1.6, g = lab.sample(0, z).ground; lab.look([0.3, g + 0.9, z + 1.6], [0, g + 0.15, z], 45); await run(0.4);
      lab.burst({ kind: 'sand', position: { x: 0, y: g, z }, direction: { x: 0, y: 1, z: 0 }, speed: 0.35 * 5 + 0.3, spread: 0.75, count: 230, size: 0.0012, radius: 0.12 });
    } else {
      const z = 1.8, g = lab.sample(0, z).ground; lab.look([0.2, g + 1.1, z + 1.3], [0, g, z], 45); await run(0.4);
      for (let k = 0; k < 3; k++) lab.burst({ kind: 'splash', position: { x: -0.7, y: g + 0.1, z: z - 0.4 }, direction: { x: 0.6, y: 0.75, z: 0.25 }, speed: 2.8, spread: 0.45, count: 45, size: 0.0024, radius: 0.1 });
    }
    lab.hooks.push(each);
    let t = 0; let k = 0;
    while (k < o.times.length) {
      lab.frame(1 / 60); t += 1 / 60;
      while (k < o.times.length && t >= o.times[k] - 1e-3) { lab.tile((k % o.cols) * o.tw, Math.floor(k / o.cols) * th, o.tw, th, [(W - cw) / 2, (H - ch) / 2, cw, ch], `${o.what} t=${t.toFixed(2)}  ${lab.alive()}`); k++; }
      await device.queue.onSubmittedWorkDone();
    }
    lab.hooks.splice(lab.hooks.indexOf(each), 1);
    return { png: lab.sheetData(), ms: lab.ms() };
  }, o);
  await writeFile(args.to ?? `shots/spray/extra-${o.what}.png`, Buffer.from(data.png, 'base64'));
  log('saved', args.to ?? `shots/spray/extra-${o.what}.png`, JSON.stringify(data.ms));
};
