// Consecutive frames at 60 fps for flicker analysis: --view eye --wind light --frames 8 --tag seq
import { VIEWS } from './views.mjs';
export default async ({ page, shot, args }) => {
  const frames = Number(args.frames ?? 8);
  const tag = args.tag ?? 'seq';
  await page.evaluate(async ({ state, wind }) => { lab.wind(wind); lab.set(state); await lab.advance(wind === 'light' ? 1 : 20); }, { state: VIEWS[args.view ?? 'eye'], wind: args.wind ?? 'light' });
  for (let i = 0; i < frames; i++) {
    await page.evaluate(async () => { lab.set({ time: lab.state.time + 1 / 60 }); await lab.render(); });
    await shot(`shots/ocean/${tag}-${i}.png`);
  }
};
