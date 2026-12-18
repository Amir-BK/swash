// GPU time of the spray passes during a run of the lab, for the budget at 2560x1440.
// --seconds 8 --every 12 --stone 1 --dig 1 --runs 3
// Samples the smoothed pass times every `every` frames once the run has settled and logs min and
// median per pass, their sum and the particle count. With --stone a 15 cm stone hits the water in
// view at 1 s, with --dig a scoop of sand is thrown every 0.5 s near the eye.
export default async ({ page, log, args }) => {
  const o = { seconds: Number(args.seconds ?? 8), every: Number(args.every ?? 12), stone: args.stone !== '0', dig: args.dig !== '0', runs: Number(args.runs ?? 3) };
  const out = await page.evaluate(async (o) => {
    const { lab } = window; const { device } = lab.world;
    const keys = ['spray.sim', 'spray.landing', 'spray.copy', 'spray.draw'];
    // A point in the water and one on dry sand along the view.
    let sea = null, beach = null;
    for (let z = -2; z > -14 && !sea; z -= 0.25) { const s = lab.sample(1, z); if (s.water[1] > 0.35) sea = { x: 1, z }; }
    for (let z = -1; z < 3 && !beach; z += 0.25) { const s = lab.sample(-2.5, z); if (s.water[1] < 0.001) beach = { x: -2.5, z, g: s.ground }; }
    const runs = [];
    for (let run = 0; run < o.runs; run++) {
      const samples = Object.fromEntries([...keys, 'sum'].map((k) => [k, []]));
      const alive = [];
      const n = Math.round(o.seconds * 60);
      for (let i = 0; i < n; i++) {
        if (o.stone && sea && i === 60) lab.throwStone({ x: sea.x, z: sea.z, r: 0.15, v: { x: 0.4, y: -5, z: -0.3 }, above: 0.1, depth: 0.9 });
        if (o.dig && beach && i % 30 === 0) lab.burst({ kind: 'sand', position: { x: beach.x, y: beach.g + 0.03, z: beach.z }, direction: { x: 0.55, y: 0.6, z: -0.58 }, speed: 2.0, spread: 0.6, count: 22, size: 0.0006, radius: 0.102 });
        lab.frame(1 / 60);
        if (i % 4 === 3) await device.queue.onSubmittedWorkDone();
        if (i >= 30 && i % o.every === 0) {
          const ms = lab.ms();
          let sum = 0;
          for (const k of keys) { samples[k].push(ms[k] ?? 0); sum += ms[k] ?? 0; }
          samples.sum.push(sum);
          alive.push(lab.alive());
        }
      }
      await device.queue.onSubmittedWorkDone();
      runs.push({ samples, alive });
    }
    return { runs, sea, beach, size: [document.querySelector('canvas').width, document.querySelector('canvas').height], all: lab.ms() };
  }, o);
  const stat = (a) => { const s = [...a].sort((x, y) => x - y); return { min: s[0], median: s[Math.floor(s.length / 2)], max: s.at(-1) }; };
  log('canvas', out.size.join('x'), 'stone at', JSON.stringify(out.sea), 'dig at', JSON.stringify(out.beach));
  out.runs.forEach((r, i) => {
    const parts = Object.entries(r.samples).map(([k, v]) => { const s = stat(v); return `${k} ${s.min.toFixed(4)}/${s.median.toFixed(4)}/${s.max.toFixed(4)}`; });
    const a = stat(r.alive);
    log(`run ${i + 1}: ms min/median/max  ${parts.join('  ')}  alive ${a.min}/${a.median}/${a.max}`);
  });
  log('last smoothed', JSON.stringify(out.all));
};
