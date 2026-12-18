// A strip of the running surf. --eye x,y,z --at x,y,z --fov 45 --from 0 --every 0.3 --n 12 --cols 4 --to file [--tw 640]
import { writeFile } from 'node:fs/promises';
const v3 = (s, d) => String(s ?? d).split(',').map(Number);
export default async ({ page, log, args }) => {
  const o = { eye: v3(args.eye, '-6,1.6,1'), at: v3(args.at, '-4,0.2,-6'), fov: Number(args.fov ?? 50), from: Number(args.from ?? 0), every: Number(args.every ?? 0.3), n: Number(args.n ?? 12), cols: Number(args.cols ?? 4), tw: Number(args.tw ?? 640), zoom: Number(args.zoom ?? 1), cx: Number(args.cx ?? 0.5), cy: Number(args.cy ?? 0.5) };
  const data = await page.evaluate(async (o) => {
    const { lab } = window;
    const W = document.querySelector('canvas').width, H = document.querySelector('canvas').height;
    const cw = W / o.zoom, ch = H / o.zoom; const th = Math.round((o.tw * ch) / cw);
    lab.sheet(o.cols * o.tw, Math.ceil(o.n / o.cols) * th);
    lab.look(o.eye, o.at, o.fov);
    const line = []; let t = 0; let k = 0; let next = o.from;
    while (k < o.n) {
      lab.frame(1 / 60); t += 1 / 60;
      if (t >= next) {
        lab.tile((k % o.cols) * o.tw, Math.floor(k / o.cols) * th, o.tw, th, [(W - cw) * o.cx, (H - ch) * o.cy, cw, ch], `t=${t.toFixed(2)}  ${lab.alive()}`);
        k++; next += o.every;
      }
      if (Math.round(t * 60) % 12 === 0) line.push(lab.alive());
      if (Math.round(t * 60) % 4 === 0) await lab.world.device.queue.onSubmittedWorkDone();
    }
    return { png: lab.sheetData(), line, ms: lab.ms() };
  }, o);
  await writeFile(args.to ?? 'shots/spray/surf.png', Buffer.from(data.png, 'base64'));
  log('saved', args.to, 'alive every 0.2 s:', data.line.join(' '), JSON.stringify(data.ms));
};
