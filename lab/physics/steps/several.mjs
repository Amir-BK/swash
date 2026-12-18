// Runs several step files in one browser session: --names a,b,c  (captures are queued, pages are cheap)
export default async (ctx) => {
  for (const name of String(ctx.args.names).split(',')) {
    ctx.log(`===== ${name}`);
    const m = await import(`./${name}.mjs?t=${Date.now()}`);
    await m.default(ctx);
    await ctx.page.evaluate(() => { lab.impacts.length = 0; lab.splashes.length = 0; });
  }
};
