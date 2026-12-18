/**
 * Step script for tools/shot.mjs. Renders scenes through the real worklet and saves them as WAV:
 *
 *   node tools/shot.mjs --url lab/audio/ --script lab/audio/record.mjs --scenes waterline,dune --seconds 60 --dir shots/audio
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export default async ({ page, log, args }) => {
  const dir = args.dir ?? 'shots/audio';
  await mkdir(dir, { recursive: true });
  const all = await page.evaluate(() => window.lab.scenes);
  const options = { ...(args.seconds ? { seconds: Number(args.seconds) } : {}), ...(args.rate ? { rate: Number(args.rate) } : {}) };
  for (const name of args.scenes ? String(args.scenes).split(',') : all) {
    const [download, result] = await Promise.all([
      page.waitForEvent('download', { timeout: 120000 }),
      page.evaluate(([n, o]) => window.lab.render(n, o), [name, options]),
    ]);
    await download.saveAs(join(dir, `${name}.wav`));
    log(`${name.padEnd(11)} ${result.seconds} s, load ${(100 * result.load).toFixed(2)} %, peak ${(20 * Math.log10(result.peak)).toFixed(1)} dBFS`);
  }
};
