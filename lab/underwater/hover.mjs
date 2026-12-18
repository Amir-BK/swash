// Holds the lens at the surface and captures the waterline: --offsets 0.006,-0.004 --pitches 0,-22 --prefix h
export default async ({ page, shot, log, args }) => {
  const offsets = String(args.offsets ?? '0.004').split(',').map(Number);
  const pitches = String(args.pitches ?? '-3').split(',').map(Number);
  const prefix = args.prefix ?? 'hover';
  await page.evaluate(() => lab.preset('split'));
  for (const [i, pitch] of pitches.entries()) {
    const offset = offsets[i % offsets.length];
    const state = await page.evaluate(async ([pitch, offset, seconds, yaw]) => {
      lab.set({ pitch, yaw });
      for (let k = 0; k < seconds * 60; k++) { lab.set({ y: lab.under.state.level + offset }); await lab.run(1 / 60); }
      return lab.state();
    }, [pitch, offset, Number(args.seconds ?? 1.5), Number(args.yaw ?? -6)]);
    log(`pitch ${pitch} offset ${offset}`, JSON.stringify(state));
    await shot(`shots/underwater/${prefix}${i}.png`);
  }
};
