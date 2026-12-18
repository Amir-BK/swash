// Captures a camera move at several times and puts them on one sheet.
// node tools/shot.mjs --url "lab/underwater/?sun=14,235" --script lab/underwater/sequence.mjs --move surfacing --times 0.5,0.7,1,1.5 --prefix s
import { execFileSync } from 'node:child_process';

export default async ({ page, shot, log, args }) => {
  const move = args.move ?? 'surfacing';
  const prefix = args.prefix ?? 'seq';
  const times = String(args.times ?? '0.45,0.6,0.75,0.9,1.1,1.4,1.8,2.3,3,4').split(',').map(Number);
  await page.evaluate((m) => lab.start(m), move);
  let last = 0;
  const files = [];
  for (const t of times) {
    const state = await page.evaluate(async (dt) => { await lab.play(dt); return { ...lab.state(), drops: lab.under.lens.drops.count, lens: lab.under.lens.wet }; }, t - last);
    last = t;
    const file = `shots/underwater/${prefix}-${String(Math.round(t * 100)).padStart(3, '0')}.png`;
    await shot(file);
    files.push(file);
    log(t, JSON.stringify(state));
  }
  const n = files.length;
  const filter = `${files.map((_, i) => `[${i}]scale=960:-1[v${i}]`).join(';')};${files.map((_, i) => `[v${i}]`).join('')}xstack=inputs=${n}:layout=${files.map((_, i) => `${i % 2 ? 'w0' : '0'}_${Array.from({ length: i >> 1 }, () => 'h0').join('+') || '0'}`).join('|')}:fill=black`;
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...files.flatMap((f) => ['-i', f]), '-filter_complex', filter, `shots/underwater/${prefix}-sheet.png`]);
  log(`sheet shots/underwater/${prefix}-sheet.png`);
};
