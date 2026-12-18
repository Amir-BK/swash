/**
 * Captures every state of the interface.
 *
 *   node tools/shot.mjs --url lab/ui/ --script lab/ui/steps/states.mjs [--sizes 1920x1080,390x844] [--only panel,ring] [--lang en]
 *        [--media transparency,contrast,forced,motion] [--dir shots/ui/media]
 *
 * Sizes below 500 px width run as a phone: touch, coarse pointer, three device pixels per CSS pixel.
 */
export default async ({ page, log, origin, args }) => {
  const sizes = String(args.sizes ?? '1920x1080,2560x1440,390x844').split(',');
  const only = args.only ? String(args.only).split(',') : null;
  const lang = args.lang ?? 'de';
  // Preferences of the visitor, emulated through CDP since Playwright has no switch for reduced transparency.
  const MEDIA = { transparency: ['prefers-reduced-transparency', 'reduce'], contrast: ['prefers-contrast', 'more'], forced: ['forced-colors', 'active'], motion: ['prefers-reduced-motion', 'reduce'] };
  const media = args.media ? String(args.media).split(',').map((m) => MEDIA[m] ?? (() => { throw new Error(`unknown media ${m}`); })()) : [];
  const out = args.dir ?? 'shots/ui';
  const browser = page.context().browser();
  await page.goto('about:blank');

  for (const size of sizes) {
    const [width, height] = size.split('x').map(Number);
    const phone = Math.min(width, height) < 500;
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: phone ? 3 : 1, hasTouch: phone, isMobile: phone, locale: lang === 'de' ? 'de-DE' : 'en-US' });
    const p = await context.newPage();
    if (media.length) await (await context.newCDPSession(p)).send('Emulation.setEmulatedMedia', { features: media.map(([name, value]) => ({ name, value })) });
    p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !m.location().url.endsWith('/favicon.ico') && !m.text().includes('crbug.com/369219127')) log(`[${size} ${m.type()}] ${m.text().slice(0, 600)}`); });
    p.on('pageerror', (e) => log(`[${size} pageerror] ${e.stack ?? e.message}`));
    const open = async (query = '') => {
      await p.goto(`${origin}/lab/ui/?lang=${lang}${query}`);
      await p.waitForFunction(() => window.__ready === true, null, { timeout: 60000 });
    };
    const sleep = (ms) => p.waitForTimeout(ms);
    const wants = (section) => !only || only.some((o) => o.startsWith(section) || section.startsWith(o));
    const save = async (name) => {
      if (only && !only.some((o) => name.startsWith(o))) return;
      await p.screenshot({ path: `${out}/${size}/${lang === 'de' ? '' : `${lang}-`}${name}.png` });
    };
    const bg = (name) => p.evaluate((n) => window.lab.bg(n), name);
    const run = (code, arg) => p.evaluate(code, arg);
    const press = async (selector) => { if (phone) await p.tap(selector); else await p.click(selector); };
    const away = async () => { if (!phone) await p.mouse.move(width * 0.4, height * 0.6); };

    await open();
    if (wants('rest')) {
      await bg('shore');
      await away();
      await sleep(2800);
      await save('rest');
      if (!phone) { await p.mouse.move(width - 120, 110, { steps: 4 }); await sleep(500); await save('rest-near'); }
    }
    if (wants('panel')) {
      for (const name of ['shore', 'foam', 'rock', 'sun', 'lagoon', 'night', 'nightFoam']) {
        await bg(name);
        await run(() => window.lab.ui.open('light'));
        await away();
        await sleep(1400);
        await save(`panel-${name}`);
      }
      await run(() => window.lab.ui.close());
    }
    if (wants('group')) {
      await bg('shore');
      for (const group of ['light', 'sea', 'water', 'sound', 'view', 'graphics']) {
        await run((g) => window.lab.ui.open(g), group);
        await away();
        await sleep(700);
        await save(`group-${group}`);
      }
      await press('.sw-more');
      for (const group of ['light', 'sea', 'graphics']) {
        await run((g) => window.lab.ui.open(g), group);
        await away();
        await sleep(700);
        await save(`group-${group}-more`);
      }
      await press('.sw-more');
      await run(() => window.lab.ui.close());
    }
    if (wants('drag')) {
      for (const [name, key] of [['shore', 'time'], ['rock', 'time'], ['foam', 'swellHeight'], ['night', 'wind']]) {
        await bg(name);
        await run((k) => window.lab.ui.open(k === 'time' ? 'light' : 'sea'), key);
        await sleep(700);
        const box = await p.locator(key === 'time' ? '.sw-slider--day' : '.sw-rows:not([hidden]) .sw-slider', key === 'time' ? undefined : { hasText: key === 'wind' ? /^Wind/ : /^(Wellenhöhe|Wave height)/ }).first().boundingBox();
        const at = { x: box.x + box.width * 0.5, y: box.y + box.height * 0.4 };
        if (phone) {
          const client = await context.newCDPSession(p);
          await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
          for (let i = 1; i <= 6; i++) await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x + i * 8, y: at.y }] });
          await sleep(500);
          await save(`drag-${name}-${key}`);
          await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else {
          await p.mouse.move(at.x, at.y);
          await p.mouse.down();
          await p.mouse.move(at.x + 40, at.y, { steps: 6 });
          await sleep(500);
          await save(`drag-${name}-${key}`);
          await p.mouse.up();
        }
        await run(() => window.lab.settings.reset());
        await sleep(500);
      }
      await run(() => window.lab.ui.close());
    }
    if (wants('action') && !phone) {
      await bg('shore');
      await run(() => window.lab.ui.open('light'));
      await sleep(700);
      await p.hover('.sw-action >> nth=0');
      await sleep(700);
      await save('action-tooltip');
      await p.click('.sw-action >> nth=2');
      await sleep(400);
      await save('action-reset-armed');
      await p.click('.sw-action >> nth=2');
      await sleep(600);
      await save('action-reset-done');
      await p.hover('.sw-mood >> nth=3');
      await sleep(400);
      await save('action-mood-hover');
      await run(() => window.lab.ui.close());
      await sleep(2600);
    }
    if (wants('focus') && !phone) {
      await bg('shore');
      await p.keyboard.press('x');
      await sleep(800);
      await save('focus-mood');
      await p.keyboard.press('Tab');
      await sleep(300);
      await save('focus-tab');
      await p.keyboard.press('Tab');
      await sleep(300);
      await save('focus-day');
      await p.keyboard.press('Tab');
      await sleep(300);
      await save('focus-slider');
      for (let i = 0; i < 2; i++) await p.keyboard.press('Tab');
      await sleep(500);
      await save('focus-action');
      await p.keyboard.press('Escape');
      await sleep(600);
    }
    if (wants('help')) {
      for (const name of ['shore', 'night']) {
        await bg(name);
        await run(() => window.lab.ui.openHelp());
        await away();
        await sleep(1400);
        await save(`help-${name}`);
      }
      if (!phone) { await p.locator('.sw-help__tabs .sw-tab').last().click(); await away(); await sleep(500); await save('help-gamepad'); }
      await run(() => window.lab.ui.close());
    }
    if (wants('ring')) {
      for (const [name, index] of [['shore', -1], ['shore', 1], ['foam', 4], ['rock', 2], ['night', 3]]) {
        await bg(name);
        await run(([x, y, i]) => { window.lab.openRing(x, y); window.lab.ui.toolRing.setHighlight(i); }, [width / 2, height / 2, index]);
        await sleep(700);
        await save(`ring-${name}${index < 0 ? '-open' : ''}`);
        await run(() => window.lab.ui.toolRing.close());
        await sleep(300);
      }
    }
    if (wants('note')) {
      await bg('shore');
      await run(() => window.lab.ui.notices.hint(window.lab.ui.entries, true));
      await sleep(900);
      await save('note-hint');
      await run(() => window.lab.ui.dismissHint());
      await sleep(700);
      await run(() => window.lab.ui.notices.sound(true));
      await sleep(900);
      await save('note-sound');
      await run(() => window.lab.ui.notices.sound(false));
      await bg('night');
      await run(() => window.lab.ui.notices.hint(window.lab.ui.entries, true));
      await sleep(900);
      await save('note-hint-night');
      await run(() => window.lab.ui.dismissHint());
      await sleep(700);
      await run(() => window.lab.ui.toast({ de: 'Foto gespeichert', en: 'Photo saved' }, { icon: 'photo', duration: 4000 }));
      await sleep(900);
      await save('note-toast-night');
    }
    if (wants('stats')) {
      await bg('shore');
      await run(() => window.lab.settings.set('stats', true));
      await sleep(900);
      await save('stats');
      await run(() => window.lab.settings.set('stats', false));
    }
    if (wants('trouble')) {
      for (const kind of ['webgpu-missing', 'adapter-missing', 'float32-filterable-missing', 'device-lost']) {
        await run((k) => { window.lab.ui.clearTrouble(); window.lab.ui.showTrouble(new Error(k)); }, kind);
        await sleep(300);
        await save(`trouble-${kind}`);
      }
      await run(() => { window.lab.ui.clearTrouble(); window.lab.ui.showTrouble(new Error('Validation failed: binding 3 of group 0 is missing in "water.step"')); });
      await sleep(300);
      await save('trouble-failed');
    }
    if (wants('start')) {
      await open('&start');
      await run(() => { const { ui, STEPS } = window.lab; ui.setProgress(0.42, STEPS[1][1]); });
      await sleep(1000);
      await save('start-progress');
      // The way out is slowed down to capture a few moments of it.
      await run(() => { window.lab.ui.setProgress(1, window.lab.STEPS[4][1]); });
      await sleep(900);
      await run(() => { void window.lab.ui.enter(); });
      await sleep(652);
      for (const [i, ms] of [[1, 450], [2, 250], [3, 250], [4, 250], [5, 300]]) {
        await sleep(ms);
        await run(() => document.getAnimations().forEach((a) => a.pause()));
        await save(`start-leave-${i}`);
        await run(() => document.getAnimations().forEach((a) => a.play()));
      }
    }
    await context.close();
    log(`captured ${size}`);
  }
};
