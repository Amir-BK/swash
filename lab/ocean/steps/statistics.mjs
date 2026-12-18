// Wave statistics read back from the GPU textures against the spectrum and against Cox and Munk (1954).
// node tools/shot.mjs --url lab/ocean/ --script lab/ocean/steps/statistics.mjs
const f = (x, d = 4) => x.toFixed(d);
export default async ({ page, log }) => {
  for (const film of [0, 0.8]) {
    log(film === 0 ? 'clean sea' : film === 1 ? 'slick sea' : 'default film 0.8');
    for (const speed of [4.5, 7, 10.5]) {
      const r = await page.evaluate(async ([speed, film]) => {
        lab.wind({ speed, film });
        await lab.advance(16);
        return await lab.stats(12, 4);
      }, [speed, film]);
      const slick = speed < 6 && film === 1;
      log(`  U ${speed} m/s, peak ${f(r.peakWavelength, 1)} m: Hs ${f(r.Hs, 3)} m (spectrum ${f(r.HsExpected, 3)}) | mss ${f(r.mss)} (spectrum ${f(r.mssSpectrum)}, Cox-Munk ${slick ? `slick ${f(r.mssSlick)}` : `clean ${f(r.mssCoxMunk)}`}) | along ${f(r.along)} across ${f(r.across)} | CM clean ${f(r.alongCoxMunk)} ${f(r.acrossCoxMunk)} | whitecaps ${f(100 * r.whitecaps, 2)} % (wanted ${f(100 * r.whitecapsExpected, 2)} %, Monahan ${f(3.84e-4 * speed ** 3.41, 2)} %)`);
      if (film === 0) for (const b of r.bands) log(`      tile ${b.patch} m, waves ${b.wavelengths[0]} .. ${b.wavelengths[1]} m: Hs ${f(b.Hs)} (${f(b.HsExpected)})  mss ${f(b.mss, 5)} (${f(b.mssExpected, 5)})`);
    }
  }
};
