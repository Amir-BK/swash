/**
 * WCAG contrast of every word and icon against what is really rendered under it.
 *
 *   node tools/shot.mjs --url lab/ui/ --script lab/ui/steps/contrast.mjs [--samples 40] [--size 1920x1080]
 *
 * The page is captured with invisible text, then each text box is compared pixel by
 * pixel with the colour the text would have there. Reported is the 5th percentile of
 * the box, so single noisy pixels do not count. Needed: 4.5 for text, 3 for icons.
 */
const SCREENS = {
  light: "ui.open('light')", sea: "ui.open('sea')", water: "ui.open('water')", graphics: "ui.open('graphics')", help: 'ui.openHelp()',
};

export default async ({ page, log, args }) => {
  const samples = Number(args.samples ?? 40);
  const ruler = await page.context().browser().newPage();
  await page.addStyleTag({ content: '.sw-root, .sw-root *, .sw-root *::before, .sw-root *::after { transition: none !important; animation: none !important; }' });
  const hide = await page.addStyleTag({ content: '.sw-root * { -webkit-text-fill-color: transparent !important; } .sw-root .sw-icon { visibility: hidden !important; }' });
  await hide.evaluate((style) => { style.media = 'not all'; });

  /** Boxes, colours and opacities of everything that has to be read. */
  const collect = () => page.evaluate(() => {
    const out = [];
    const alphaOf = (element) => { let a = 1; for (let at = element; at && !at.classList?.contains('sw-root'); at = at.parentElement) a *= Number(getComputedStyle(at).opacity); return a; };
    const root = document.querySelector('.sw-root');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const push = (element, box, text, kind) => {
      if (box.width < 2 || box.height < 2 || box.bottom < 0 || box.top > innerHeight) return;
      const style = getComputedStyle(element);
      if (style.visibility === 'hidden') return;
      const alpha = alphaOf(element);
      if (alpha < 0.05) return;
      out.push({ text, kind, color: style.color, alpha, x: box.x, y: box.y, width: box.width, height: box.height });
    };
    while (walker.nextNode()) {
      const node = walker.currentNode, text = node.textContent.trim();
      if (!text || node.parentElement.closest('style, [hidden], .sw-start, .sw-hidden-text, .sw-tip:not(.sw-tip--shown), .sw-title--ghost')) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const box of range.getClientRects()) push(node.parentElement, box, text, 'text');
    }
    for (const icon of root.querySelectorAll('.sw-icon')) if (!icon.closest('[hidden]')) push(icon, icon.getBoundingClientRect(), icon.closest('button')?.getAttribute('aria-label') ?? 'icon', 'icon');
    return out;
  });

  const measure = async () => {
    const boxes = await collect();
    await hide.evaluate((style) => { style.media = 'all'; });
    const picture = (await page.screenshot()).toString('base64');
    await hide.evaluate((style) => { style.media = 'not all'; });
    return await ruler.evaluate(async ({ boxes, picture }) => {
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${picture}`)).blob());
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(image, 0, 0);
      const linear = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
      const luminance = (r, g, b) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
      const parse = (color) => {
        const m = color.match(/[\d.]+/g).map(Number);
        return color.startsWith('color(') ? [m[0] * 255, m[1] * 255, m[2] * 255, m[3] ?? 1] : [m[0], m[1], m[2], m[3] ?? 1];
      };
      return boxes.map((box) => {
        const x = Math.max(0, Math.floor(box.x)), y = Math.max(0, Math.floor(box.y));
        const { data } = context.getImageData(x, y, Math.max(1, Math.ceil(box.width)), Math.max(1, Math.ceil(box.height)));
        const [r, g, b, a] = parse(box.color);
        const alpha = a * box.alpha;
        const ratios = [];
        for (let i = 0; i < data.length; i += 4) {
          const under = luminance(data[i], data[i + 1], data[i + 2]);
          const ink = luminance(...[r, g, b].map((v, k) => v * alpha + data[i + k] * (1 - alpha)));
          ratios.push((Math.max(under, ink) + 0.05) / (Math.min(under, ink) + 0.05));
        }
        ratios.sort((p, q) => p - q);
        return { text: box.text, kind: box.kind, ratio: ratios[Math.floor(ratios.length * 0.05)] };
      });
    }, { boxes, picture });
  };

  const settle = async (backdrop) => {
    await page.evaluate(async (b) => {
      const { stage, ui, BACKDROPS } = window.uiLab;
      await stage.show(typeof b === 'string' ? BACKDROPS[b] : b);
      // The visitor sees the settled choice: far more updates than the app sends, and past the dwell time.
      for (let i = 0; i < 30; i++) ui.setBackdropLuminance(stage.luminance);
      await new Promise((done) => setTimeout(done, 1260));
      for (let i = 0; i < 4; i++) ui.setBackdropLuminance(stage.luminance);
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    }, backdrop);
  };

  const summary = [];
  const report = async (name, screens) => {
    const worst = { text: { ratio: 99 }, icon: { ratio: 99 } };
    for (const screen of screens) {
      await page.evaluate(`window.uiLab.${SCREENS[screen]}`);
      await page.waitForTimeout(420);
      for (const entry of await measure()) if (entry.ratio < worst[entry.kind].ratio) worst[entry.kind] = { ...entry, screen };
    }
    const state = await page.evaluate(() => ({ variant: document.querySelector('.sw-root').dataset.glass, veil: document.querySelector('.sw-root').style.getPropertyValue('--sw-veil-strength'), luminance: window.uiLab.stage.luminance }));
    summary.push({ name, ...state, text: worst.text, icon: worst.icon });
    return summary[summary.length - 1];
  };
  const line = (s) => `${String(s.name).padEnd(12)} picture ${s.luminance.toFixed(2)}  ${s.variant.padEnd(5)} veil ${s.veil}  text ${s.text.ratio.toFixed(2)} (${s.text.screen}: ${s.text.text})  icon ${s.icon.ratio.toFixed(2)} (${s.icon.text})`;

  for (const name of await page.evaluate(() => Object.keys(window.uiLab.BACKDROPS))) {
    await settle(name);
    log(line(await report(name, Object.keys(SCREENS))));
  }
  const fixed = summary.length;
  for (let i = 0; i < samples; i++) {
    const at = 4 + (i * 554) / Math.max(1, samples - 1);
    await settle({ at });
    await report(`t=${at.toFixed(0)}`, ['light']);
  }
  const film = summary.slice(fixed).sort((a, b) => a.text.ratio - b.text.ratio);
  if (film.length) {
    log(`\nwhole film, ${film.length} pictures, worst first`);
    for (const s of film.slice(0, 6)) log(line(s));
    const ratios = film.map((s) => s.text.ratio);
    log(`text ratio: minimum ${ratios[0].toFixed(2)}, 10 % ${ratios[Math.floor(ratios.length * 0.1)].toFixed(2)}, median ${ratios[Math.floor(ratios.length / 2)].toFixed(2)}; below 4.5: ${ratios.filter((r) => r < 4.5).length}`);
  }
  const bad = summary.filter((s) => s.text.ratio < 4.5 || s.icon.ratio < 3);
  log(bad.length ? `FAILED on ${bad.map((s) => s.name).join(', ')}` : 'passed: every text at least 4.5, every icon at least 3');
};
