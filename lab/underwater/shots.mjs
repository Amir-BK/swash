// node tools/shot.mjs --url "lab/underwater/" --script lab/underwater/shots.mjs --views diver,up --prefix a
// A view may carry overrides: "diver:y=-1.2:pitch=10". Saves shots/underwater/<prefix>-<view>.png
export default async ({ page, shot, log, args }) => {
  const prefix = args.prefix ?? 'view';
  for (const item of String(args.views ?? 'diver,up,split').split(',')) {
    const [name, ...rest] = item.split(':');
    const over = Object.fromEntries(rest.map((r) => r.split('=')).map(([k, v]) => [k, Number(v)]));
    const state = await page.evaluate(async ([name, over]) => {
      await lab.preset(name);
      lab.set(over);
      lab.post.cut();
      lab.under.cut();
      await lab.run(0.7);
      return lab.state();
    }, [name, over]);
    log(item, JSON.stringify(state));
    const tag = rest.length ? '-' + rest.join('-').replace(/[=.]/g, '') : '';
    await shot(`shots/underwater/${prefix}-${name}${tag}.png`);
  }
};
