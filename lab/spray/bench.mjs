// Stones of 5, 15 and 40 cm at 2, 5 and 9 m/s over time, one sheet.
// node tools/shot.mjs --url "lab/spray/?swell=0&stones=0&sun=25&az=224" --size 1600x900 --script lab/spray/bench.mjs --to shots/spray/bench.png
import { writeFile } from 'node:fs/promises';
export default async ({ page, log, args }) => {
  const o = {
    sizes: String(args.sizes ?? '5,15,40').split(',').map(Number), speeds: String(args.speeds ?? '2,5,9').split(',').map(Number),
    times: String(args.times ?? '0.034,0.084,0.15,0.234,0.367,0.534,0.8').split(',').map(Number), z: Number(args.z ?? -13), tw: Number(args.tw ?? 360), th: Number(args.th ?? 270), wide: Number(args.wide ?? 1),
  };
  const data = await page.evaluate(async (o) => {
    const { lab } = window;
    const W = document.querySelector('canvas').width, H = document.querySelector('canvas').height;
    lab.sheet(o.times.length * o.tw, o.sizes.length * o.speeds.length * o.th);
    let row = 0; let peak = 0; const info = [];
    for (const size of o.sizes) for (const u of o.speeds) {
      const r = size / 200;
      const level = lab.sample(0, o.z).water[0];
      // Frame the whole event: jets rise highest.
      const jet = (0.5 * (0.62 * u + 0.25) / 0.62 + 0.7 * Math.sqrt(9.81 * r)) ** 2 / 19.62;
      const high = Math.max(0.16, 1.15 * jet + 2 * r, ((0.62 * u + 0.25) * 0.95) ** 2 / 19.62 + 2 * r) * o.wide;
      const dist = Math.max(1.0, high * 2.3);
      lab.clearStones(); lab.spray.clear();
      lab.look([0.25 * dist, level + 0.42 * dist + 0.3 * high, o.z + dist], [0, level + 0.36 * high, o.z], 40);
      for (let i = 0; i < 40; i++) lab.frame(1 / 60);
      lab.throwStone({ x: 0, z: o.z, r, v: { x: 0.1 * u, y: -u, z: -0.06 * u }, above: 0.02 + u / 60, depth: 0.9 });
      let t = -1 / 60; let k = 0;
      const ch = H; const cw = Math.min(W, (H * o.tw) / o.th);
      while (k < o.times.length) {
        lab.frame(1 / 60); t += 1 / 60;
        while (k < o.times.length && t >= o.times[k] - 1e-3) {
          lab.tile(k * o.tw, row * o.th, o.tw, o.th, [(W - cw) / 2, 0, cw, ch], k === 0 ? `${size} cm  ${u} m/s` : `${t.toFixed(2)} s`);
          k++;
        }
        await lab.world.device.queue.onSubmittedWorkDone();
        peak = Math.max(peak, lab.alive());
      }
      info.push(`${size}cm ${u}m/s peak ${peak} high ${high.toFixed(2)}`); peak = 0;
      for (let i = 0; i < 10; i++) { lab.world.advance(1.2, 1 / 30); await lab.world.device.queue.onSubmittedWorkDone(); }
      row++;
    }
    return { png: lab.sheetData(), info, ms: lab.ms() };
  }, o);
  await writeFile(args.to ?? 'shots/spray/bench.png', Buffer.from(data.png, 'base64'));
  log('saved', args.to ?? 'shots/spray/bench.png', data.info.join(' | '), JSON.stringify(data.ms));
};
