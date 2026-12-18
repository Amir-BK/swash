// One or more pictures: --views "close:boulder_dome,sea:boulder_split" --dir shots/rocks
export default async ({ page, shot, log, args }) => {
  const dir = args.dir ?? 'shots/rocks';
  for (const item of String(args.views ?? 'overview').split(',')) {
    const [view, id, extra] = item.split(':');
    const options = { ...(id ? (view === 'class' || view === 'hulls' ? { sizeClass: id } : { id }) : {}), ...(extra ? JSON.parse(extra.replaceAll(';', ',').replaceAll("'", '"')) : {}) };
    await page.evaluate(([v, o]) => lab.show(v, o), [view, options]);
    if (args.look) { const [eye, target, fov] = JSON.parse(args.look); await page.evaluate(([e, t, f]) => lab.look(e, t, f), [eye, target, fov]); }
    await shot(`${dir}/${[view, id].filter(Boolean).join('-')}.png`);
  }
};
