// Does the graphics chip read the same colours from the BC7 blocks as our software decoder? All files with --all.
export default async ({ page, log, args }) => {
  const files = await page.evaluate(() => lab.files);
  const pick = args.all ? files : files.filter((f) => /^(boulder_split|boulder_black|cobble_rose|shell_lambis)_/.test(f));
  let texels = 0, different = 0, largest = 0;
  const modes = {};
  for (const f of pick) {
    const r = await page.evaluate((name) => lab.verify(name), f);
    texels += r.texels;
    different += r.different;
    largest = Math.max(largest, r.largest);
    for (const [m, n] of Object.entries(r.modes)) modes[m] = (modes[m] ?? 0) + n;
    if (r.different || !args.all) log(JSON.stringify(r));
  }
  log(`${pick.length} files, ${(texels / 1e6).toFixed(1)} M texels, ${different} channel values differ, largest difference ${largest}, blocks ${JSON.stringify(modes)}`);
  log(JSON.stringify(await page.evaluate(() => lab.info())));
};
