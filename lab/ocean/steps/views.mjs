// Captures the standard views: node tools/shot.mjs --url lab/ocean/ --script lab/ocean/steps/views.mjs --views eye,side --winds light --tag a
const D = Math.PI / 180;
const OPEN = { fov: 60, sunElevation: 14, sunAzimuth: 0, glint: 1 };
export const VIEWS = {
  eye: { ...OPEN, eye: [0, 1.7, 0], yaw: 0, pitch: -4 * D, shore: 8 },
  side: { ...OPEN, eye: [0, 1.7, 0], yaw: 1.2, pitch: -4 * D, shore: 8 },
  mast: { ...OPEN, eye: [0, 15, 0], yaw: 0, pitch: -10 * D, shore: 20 },
  high: { ...OPEN, eye: [0, 30, 0], yaw: 0.5, pitch: -24 * D, shore: 60 },
};
export default async ({ page, shot, args }) => {
  const views = String(args.views ?? 'eye,side').split(',');
  const winds = String(args.winds ?? 'light').split(',');
  const tag = args.tag ? `-${args.tag}` : '';
  for (const wind of winds) {
    await page.evaluate(async ({ wind, extra }) => {
      lab.wind(wind);
      if (extra) lab.wind(JSON.parse(extra));
      await lab.advance(wind === 'calm' || wind === 'light' ? 1 : 20);
    }, { wind, extra: args.set ? String(args.set) : null });
    for (const v of views) {
      await page.evaluate(async ({ state, more }) => { lab.set(state); if (more) lab.set(JSON.parse(more)); await lab.render(); }, { state: VIEWS[v], more: args.state ? String(args.state) : null });
      await shot(`shots/ocean/${v}-${wind}${tag}.png`);
    }
  }
};
