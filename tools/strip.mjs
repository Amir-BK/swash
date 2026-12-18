/**
 * Step script for shot.mjs: a time series from a fixed camera as one contact sheet.
 *   node tools/shot.mjs --url "?quality=high" --size 1280x720 --script tools/strip.mjs --sheet shots/strip.jpg \
 *     [--count 12 --every 0.5 --cols 3 --warm 8 --cam "-4,1.7,1.5,3,-0.2,-5,55"]
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export default async ({ page, log, args }) => {
  const n = Number(args.count ?? 12);
  const cols = Number(args.cols ?? 3);
  const dir = await mkdtemp(join(tmpdir(), 'strip-'));
  const cam = args.cam ? String(args.cam).split(',').map(Number) : null;
  await page.evaluate(async ([warm, c, before]) => {
    if (before) await (0, eval)(`(async () => { ${before} })()`);
    if (c) window.swash.look([c[0], c[1], c[2]], [c[3], c[4], c[5]], c[6] ?? 55);
    await window.swash.advance(warm, 24);
  }, [Number(args.warm ?? 8), cam, args.before ?? '']);
  for (let i = 0; i < n; i++) {
    if (i) await page.evaluate((s) => window.swash.advance(s, 12), Number(args.every ?? 0.5));
    await page.screenshot({ path: join(dir, `${String(i).padStart(3, '0')}.png`) });
  }
  const out = resolve(args.sheet ?? 'shots/strip.jpg');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', join(dir, '%03d.png'), '-vf', `scale=${Number(args.tile ?? 640)}:-1,tile=${cols}x${Math.ceil(n / cols)}:padding=4`, '-frames:v', '1', '-q:v', '3', out]);
  await rm(dir, { recursive: true, force: true });
  log('saved', out);
};
