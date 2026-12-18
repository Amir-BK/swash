// Runs an expression per capture: --steps "name|js;name|js"
export default async ({ page, shot, log, args }) => {
  for (const step of String(args.steps).split(';;')) {
    const [name, js] = step.split('|');
    const r = await page.evaluate(`(async () => { ${js} })()`);
    if (r !== undefined) log(name, typeof r === 'string' ? r : JSON.stringify(r));
    if (!name.startsWith('-')) await shot(`shots/underwater/${name}.png`);
  }
};
