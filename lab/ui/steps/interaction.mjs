/**
 * Works every part of the interface with real input events and checks the result.
 *
 *   node tools/shot.mjs --url lab/ui/ --script lab/ui/steps/interaction.mjs [--only rest,slider,ring,...]
 *
 * One line per check, a summary at the end, and a failed run when any check fails.
 * Parts: rest, open, slider, rows, actions, sound, start, isolation, ring, dispose, touch, calm.
 */
const PARTS = ['rest', 'open', 'slider', 'rows', 'actions', 'sound', 'start', 'isolation', 'ring', 'dispose', 'touch', 'calm'];

export default async ({ page, log, origin, args }) => {
  const only = args.only ? String(args.only).split(',') : PARTS;
  const browser = page.context().browser();
  const results = [];
  const check = (part, name, ok, detail = '') => {
    results.push({ part, name, ok: Boolean(ok) });
    log(`${ok ? 'ok  ' : 'FAIL'} ${part.padEnd(9)} ${name}${detail === '' ? '' : `  (${detail})`}`);
  };
  const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;
  const round = (v, d = 3) => (typeof v === 'number' ? Number(v.toFixed(d)) : v);

  /** Evaluates through CDP without the user activation that page.evaluate grants: the page stays untouched. */
  const quietly = async (context, p) => {
    const cdp = await context.newCDPSession(p);
    return async (code, arg = null) => {
      const answer = await cdp.send('Runtime.evaluate', { expression: `(${code})(${JSON.stringify(arg)})`, awaitPromise: true, returnByValue: true, userGesture: false });
      if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
      return answer.result.value;
    };
  };

  /** A fresh page of the lab in its own browser context. Untouched pages are only ever read through run(). */
  const session = async (part, options = {}, query = '', untouched = false) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, locale: 'de-DE', acceptDownloads: true, ...options });
    const p = await context.newPage();
    p.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('favicon')) { check(part, 'no console error', false, m.text().slice(0, 300)); } });
    p.on('pageerror', (e) => check(part, 'no page error', false, (e.stack ?? e.message).slice(0, 400)));
    await p.goto(`${origin}/lab/ui/?lang=de${query}`);
    if (untouched) {
      const run = await quietly(context, p);
      for (let i = 0; i < 600 && !(await run(() => window.__ready === true)); i++) await p.waitForTimeout(100);
      return { context, p, run };
    }
    await p.waitForFunction(() => window.__ready === true, null, { timeout: 60000 });
    return { context, p };
  };
  const evaluate = (p, code, arg) => p.evaluate(code, arg);
  const settle = (p, ms = 500) => p.waitForTimeout(ms);
  const value = (p, key) => evaluate(p, (k) => window.lab.settings.get(k), key);
  const centre = (b) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  const row = (p, label) => p.locator('.sw-rows:not([hidden]) .sw-row', { has: p.locator('.sw-label', { hasText: new RegExp(`^${label}$`) }) }).first();
  const sceneEvents = (p) => evaluate(p, () => window.lab.scene.filter((e) => !e.startsWith('key ')));
  const clearScene = (p) => evaluate(p, () => { window.lab.scene.length = 0; window.lab.calls.length = 0; });

  /** Pixels that differ between two screenshots: count, bounding box and the largest channel step. */
  const ruler = await browser.newPage();
  const difference = async (a, b) => ruler.evaluate(async ([a, b]) => {
    const load = async (data) => {
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, image.width, image.height);
    };
    const [x, y] = await Promise.all([load(a), load(b)]);
    let count = 0, max = 0, left = Infinity, top = Infinity, right = -1, bottom = -1;
    for (let i = 0; i < x.data.length; i += 4) {
      const d = Math.max(Math.abs(x.data[i] - y.data[i]), Math.abs(x.data[i + 1] - y.data[i + 1]), Math.abs(x.data[i + 2] - y.data[i + 2]));
      if (d <= 2) continue;
      const px = (i / 4) % x.width, py = Math.floor(i / 4 / x.width);
      count++;
      max = Math.max(max, d);
      left = Math.min(left, px); right = Math.max(right, px); top = Math.min(top, py); bottom = Math.max(bottom, py);
    }
    return { count, max, box: count ? [left, top, right, bottom] : null };
  }, [a.toString('base64'), b.toString('base64')]);
  /** The same picture with the whole interface taken out. */
  const without = async (p) => {
    await evaluate(p, () => { document.querySelector('.sw-root').style.display = 'none'; });
    const shot = await p.screenshot();
    await evaluate(p, () => { document.querySelector('.sw-root').style.display = ''; });
    return shot;
  };

  const parts = {
    // ---------------------------------------------------------------- at rest
    async rest() {
      const { context, p } = await session('rest');
      await p.mouse.move(300, 500);
      await settle(p, 2200);
      const asleep = await evaluate(p, () => !document.querySelector('.sw-dock').classList.contains('sw-dock--awake'));
      check('rest', 'button sleeps without the pointer near it', asleep);
      const button = await p.locator('.sw-dock__button').boundingBox();
      const plain = await without(p);
      const rest = await difference(await p.screenshot(), plain);
      const inside = rest.box && rest.box[0] >= button.x - 8 && rest.box[1] >= button.y - 8 && rest.box[2] <= button.x + button.width + 8 && rest.box[3] <= button.y + button.height + 8;
      check('rest', 'nothing but the faint button changes the picture', rest.count === 0 || inside, `${rest.count} px changed, largest step ${rest.max}/255, box ${JSON.stringify(rest.box)}`);

      await p.mouse.move(button.x - 120, button.y + 60, { steps: 4 });
      await settle(p, 450);
      check('rest', 'pointer within reach wakes the button', await evaluate(p, () => document.querySelector('.sw-dock').classList.contains('sw-dock--awake')));
      await p.mouse.move(300, 500, { steps: 3 });
      await settle(p, 2300);
      check('rest', 'button goes back to sleep', await evaluate(p, () => !document.querySelector('.sw-dock').classList.contains('sw-dock--awake')));

      // A drag in the scene that passes the corner must not wake it.
      await p.mouse.down();
      await p.mouse.move(button.x - 60, button.y + 40, { steps: 6 });
      await settle(p, 200);
      const woke = await evaluate(p, () => document.querySelector('.sw-dock').classList.contains('sw-dock--awake'));
      await p.mouse.up();
      check('rest', 'a scene drag passing the corner leaves it asleep', !woke);

      await evaluate(p, () => window.lab.ui.setHidden(true));
      await settle(p, 400);
      const hidden = await difference(await p.screenshot(), plain);
      check('rest', 'hidden interface leaves every pixel alone', hidden.count === 0, `${hidden.count} px changed`);
      await context.close();
    },

    // ---------------------------------------------------------------- open and close
    async open() {
      const { context, p } = await session('open');
      await p.click('.sw-dock__button');
      // The spring overshoots by about 2 px and has come to rest after 0.8 s.
      await settle(p, 1200);
      const state = await evaluate(p, () => ({
        open: window.lab.ui.isOpen, expanded: document.querySelector('.sw-dock__button').getAttribute('aria-expanded'),
        glass: document.querySelector('.sw-dock__glass').getBoundingClientRect().width, page: document.querySelector('.sw-panel').getBoundingClientRect().width,
        focusInside: document.querySelector('.sw-root').contains(document.activeElement),
      }));
      check('open', 'click on the button opens the settings', state.open && state.expanded === 'true');
      check('open', 'glass grows to the size of the page', near(state.glass, state.page, 1.5), `glass ${round(state.glass, 1)} px, page ${round(state.page, 1)} px`);
      check('open', 'panel width within 280 to 320 px', state.page >= 280 && state.page <= 320, `${round(state.page, 1)} px`);
      check('open', 'a mouse click does not pull the keyboard focus into the panel', !state.focusInside);
      await p.keyboard.press('Escape');
      await settle(p, 600);
      check('open', 'Escape closes', !(await evaluate(p, () => window.lab.ui.isOpen)));

      await p.keyboard.press('x');
      await settle(p, 600);
      const keyed = await evaluate(p, () => ({ open: window.lab.ui.isOpen, focus: document.activeElement?.className ?? '', inside: document.querySelector('.sw-panel').contains(document.activeElement) }));
      check('open', 'X opens with the focus inside the panel', keyed.open && keyed.inside, keyed.focus);
      await p.keyboard.press('Tab');
      await p.keyboard.press('Tab');
      const visible = await evaluate(p, () => document.activeElement.matches(':focus-visible'));
      check('open', 'keyboard focus is visible', visible);
      await p.keyboard.press('Escape');
      await settle(p, 600);
      const after = await evaluate(p, () => ({ open: window.lab.ui.isOpen, inside: document.querySelector('.sw-root').contains(document.activeElement) }));
      check('open', 'Escape closes and gives the focus back', !after.open && !after.inside);
      await p.keyboard.press('x');
      await settle(p, 300);
      await p.keyboard.press('x');
      await settle(p, 500);
      check('open', 'X toggles', !(await evaluate(p, () => window.lab.ui.isOpen)));

      // Interrupting the opening turns the movement around without jumps.
      await evaluate(p, () => window.lab.ui.open());
      await settle(p, 60);
      await evaluate(p, () => window.lab.ui.close());
      const sizes = await evaluate(p, async () => {
        const out = [];
        // By time, not by frames: headless Chrome may draw 250 frames a second.
        const t0 = performance.now();
        while (performance.now() - t0 < 1100) { out.push(document.querySelector('.sw-dock__glass').getBoundingClientRect().width); await new Promise((r) => requestAnimationFrame(r)); }
        return out;
      });
      const jumps = Math.max(...sizes.slice(1).map((w, i) => Math.abs(w - sizes[i])));
      check('open', 'closing halfway turns around smoothly', jumps < 60 && near(sizes[sizes.length - 1], 44, 1), `largest step ${round(jumps, 1)} px, end ${round(sizes[sizes.length - 1], 1)} px`);
      await context.close();
    },

    // ---------------------------------------------------------------- slider
    async slider() {
      const { context, p } = await session('slider');
      await evaluate(p, () => window.lab.ui.open('light'));
      await settle(p, 700);
      const haze = row(p, 'Dunst');
      const rowBox = await haze.boundingBox();
      const line = await haze.locator('.sw-line').boundingBox();
      const label = { x: rowBox.x + rowBox.width * 0.35, y: rowBox.y + 10 };
      const start = await value(p, 'haze');

      // Relative drag that starts on the label.
      await clearScene(p);
      await p.mouse.move(label.x, label.y);
      await p.mouse.down();
      await p.mouse.move(label.x + 10, label.y, { steps: 1 });
      await p.mouse.move(label.x + 90, label.y, { steps: 8 });
      const during = await value(p, 'haze');
      const scrub = await evaluate(p, () => ({ panel: document.querySelector('.sw-panel').classList.contains('sw-panel--scrub'), live: document.querySelectorAll('.sw-row--live').length }));
      await p.mouse.up();
      const expected = start + 80 / line.width;
      check('slider', 'drag anywhere on the row moves the value by the distance', near(during, expected, 0.015), `from ${start} to ${during}, expected ${round(expected)}`);
      check('slider', 'value changes live while dragging', during !== start);
      check('slider', 'panel steps back to the live row while dragging', scrub.panel && scrub.live === 1, JSON.stringify(scrub));
      await settle(p, 500);
      check('slider', 'panel comes back after the drag', !(await evaluate(p, () => document.querySelector('.sw-panel').classList.contains('sw-panel--scrub'))));

      // Fine control.
      const before = await value(p, 'haze');
      await p.keyboard.down('Shift');
      await p.mouse.move(label.x, label.y);
      await p.mouse.down();
      await p.mouse.move(label.x + 10, label.y, { steps: 1 });
      await p.mouse.move(label.x + 210, label.y, { steps: 10 });
      await p.mouse.up();
      await p.keyboard.up('Shift');
      const fine = (await value(p, 'haze')) - before;
      check('slider', 'Shift slows the drag down to a tenth', near(fine, (200 / line.width) * 0.1, 0.012), `moved ${round(fine)} for 200 px, expected ${round((200 / line.width) * 0.1)}`);

      // A press on the line goes there with a short glide.
      await p.mouse.click(line.x + line.width * 0.75, line.y + line.height / 2);
      await settle(p, 400);
      check('slider', 'press on the line takes that value', near(await value(p, 'haze'), 0.75, 0.015), `${await value(p, 'haze')}`);

      await p.mouse.dblclick(label.x, label.y);
      await settle(p, 450);
      check('slider', 'double click returns to the default', near(await value(p, 'haze'), 0.2, 0.001), `${await value(p, 'haze')}`);

      await p.mouse.move(label.x, label.y);
      await p.mouse.wheel(0, -100);
      await settle(p, 100);
      const wheeled = await value(p, 'haze');
      check('slider', 'one wheel notch is one coarse step', near(wheeled, 0.22, 0.001), `${wheeled}`);
      check('slider', 'the page itself never scrolls', await evaluate(p, () => scrollX === 0 && scrollY === 0 && document.scrollingElement.scrollTop === 0));

      await haze.focus();
      const keys = [];
      for (const [key, expect] of [['ArrowRight', 0.24], ['Shift+ArrowRight', 0.25], ['ArrowLeft', 0.23], ['PageUp', 0.33], ['Home', 0], ['End', 1]]) {
        await p.keyboard.press(key);
        keys.push(`${key} ${await value(p, 'haze')}/${expect}`);
        if (!near(await value(p, 'haze'), expect, 0.001)) { check('slider', `key ${key}`, false, keys.join(', ')); break; }
      }
      check('slider', 'arrows, Shift, PageUp, Home and End', keys.length === 6, keys.join(', '));
      await p.keyboard.press('Delete');
      await settle(p, 450);
      check('slider', 'Delete returns to the default', near(await value(p, 'haze'), 0.2, 0.001));
      const aria = await haze.evaluate((el) => ({ now: el.getAttribute('aria-valuenow'), text: el.getAttribute('aria-valuetext'), role: el.getAttribute('role') }));
      check('slider', 'role and ARIA values', aria.role === 'slider' && aria.now === '0.2' && /^20\s%$/.test(aria.text), JSON.stringify(aria));
      const day = await p.locator('.sw-slider--day').evaluate((el) => el.getAttribute('aria-valuetext'));
      check('slider', 'time of day speaks its part of the day', /^17:30, /.test(day), day);
      const leaked = (await evaluate(p, () => window.lab.scene)).filter((e) => /Arrow|Page|Home|End|Delete/.test(e));
      check('slider', 'keys of a focused slider stay in the panel', leaked.length === 0, leaked.join(' '));
      check('slider', 'nothing of all this reached the scene', (await sceneEvents(p)).length === 0, (await sceneEvents(p)).slice(0, 6).join(' '));

      // The time of day wraps around midnight with the keys.
      await evaluate(p, () => window.lab.settings.set('time', 23.9));
      await p.locator('.sw-slider--day').focus();
      await p.keyboard.press('ArrowRight');
      check('slider', 'time of day wraps past midnight', near(await value(p, 'time'), 0.4, 0.001), `${await value(p, 'time')}`);
      await context.close();
    },

    // ---------------------------------------------------------------- other rows, moods, tabs
    async rows() {
      const { context, p } = await session('rows');
      await evaluate(p, () => window.lab.ui.open('sound'));
      await settle(p, 700);
      const toggle = row(p, 'Ton an');
      await toggle.click();
      check('rows', 'click flips a switch', (await value(p, 'sound')) === false);
      await toggle.focus();
      await p.keyboard.press('Space');
      const checked = await toggle.getAttribute('aria-checked');
      check('rows', 'Space flips it back, aria-checked follows', (await value(p, 'sound')) === true && checked === 'true');

      await p.click('.sw-tab >> text=Wasser');
      await settle(p, 300);
      await p.click('.sw-choice__option >> text=Atlantik');
      check('rows', 'choice by click', (await value(p, 'tint')) === 'atlantic');
      await p.locator('.sw-rows:not([hidden]) .sw-choice__option[aria-checked="true"]').focus();
      await p.keyboard.press('ArrowRight');
      check('rows', 'choice by arrow key', (await value(p, 'tint')) === 'emerald');

      await p.locator('.sw-mood').nth(3).click();
      await settle(p, 200);
      const mood = await evaluate(p, () => ({ swell: window.lab.settings.get('swellHeight'), time: window.lab.settings.get('time'), title: document.querySelector('.sw-title').textContent, checked: document.querySelectorAll('.sw-mood')[3].getAttribute('aria-checked') }));
      check('rows', 'a mood applies its values and names itself', mood.swell === 0.8 && mood.time === 16.4 && mood.title === 'Brandung' && mood.checked === 'true', JSON.stringify(mood));
      await evaluate(p, () => window.lab.settings.set('wind', 5));
      await settle(p, 100);
      check('rows', 'a changed value makes it your own mood', (await p.locator('.sw-title').first().textContent()) === 'Eigene Stimmung');

      await p.locator('.sw-tab', { hasText: 'Meer' }).click();
      await settle(p, 250);
      check('rows', 'tab shows its group', await p.locator('.sw-rows:not([hidden]) .sw-label', { hasText: 'Wellenhöhe' }).isVisible());
      await p.locator('.sw-tab', { hasText: 'Meer' }).focus();
      await p.keyboard.press('ArrowRight');
      await settle(p, 250);
      check('rows', 'arrow keys walk through the tabs', await p.locator('.sw-rows:not([hidden]) .sw-label', { hasText: 'Klarheit' }).isVisible());

      await p.locator('.sw-tab', { hasText: 'Meer' }).click();
      const hiddenBefore = await p.locator('.sw-rows:not([hidden]) .sw-label', { hasText: 'Wellenrichtung' }).isVisible();
      await p.click('.sw-more');
      await settle(p, 300);
      const shown = await p.locator('.sw-rows:not([hidden]) .sw-label', { hasText: 'Wellenrichtung' }).isVisible();
      const label = await p.locator('.sw-more').textContent();
      check('rows', '"Mehr" shows the advanced entries', !hiddenBefore && shown && label.trim() === 'Weniger', label.trim());
      await p.click('.sw-more');
      await settle(p, 300);
      check('rows', 'and hides them again', !(await p.locator('.sw-rows:not([hidden]) .sw-label', { hasText: 'Wellenrichtung' }).isVisible()));
      check('rows', 'nothing reached the scene', (await sceneEvents(p)).length === 0);
      await context.close();
    },

    // ---------------------------------------------------------------- actions and keys
    async actions() {
      const { context, p } = await session('actions');
      await evaluate(p, () => window.lab.ui.open('light'));
      await settle(p, 700);
      const reset = p.locator('.sw-action[aria-label="Strand zurücksetzen"]');
      await reset.click();
      const armed = await reset.evaluate((el) => el.classList.contains('sw-action--armed'));
      const tip = await p.locator('.sw-tip--shown').first().textContent().catch(() => '');
      check('actions', 'reset asks first', armed && !(await evaluate(p, () => window.lab.calls.includes('reset'))), tip);
      await reset.click();
      await settle(p, 300);
      check('actions', 'second press resets', await evaluate(p, () => window.lab.calls.includes('reset')));
      check('actions', 'and says so', (await p.locator('.sw-toast').last().textContent()).includes('Strand zurückgesetzt'));
      await evaluate(p, () => { window.lab.calls.length = 0; });
      await reset.click();
      await settle(p, 3500);
      await reset.click();
      check('actions', 'the question expires after about 3 s', !(await evaluate(p, () => window.lab.calls.includes('reset'))) && (await reset.evaluate((el) => el.classList.contains('sw-action--armed'))));
      await settle(p, 3400);

      await p.locator('.sw-action[aria-label="Foto"]').hover();
      await settle(p, 900);
      const tooltip = await p.locator('.sw-tip--shown').first().textContent().catch(() => '');
      check('actions', 'tooltip names the key', /Foto\s*P/.test(tooltip), tooltip);

      await p.locator('.sw-action[aria-label="Hilfe"]').click();
      await settle(p, 600);
      check('actions', 'help opens from the panel', await evaluate(p, () => !document.querySelector('.sw-help').hidden && document.querySelector('.sw-help').classList.contains('sw-page--shown')));
      await p.click('.sw-back');
      await settle(p, 600);
      check('actions', 'back returns to the settings', await evaluate(p, () => document.querySelector('.sw-panel').classList.contains('sw-page--shown') && window.lab.ui.isOpen));
      await p.keyboard.press('Escape');
      await settle(p, 500);

      const download = p.waitForEvent('download', { timeout: 8000 });
      await p.keyboard.press('p');
      const file = await download.then((d) => d.suggestedFilename(), () => '');
      await settle(p, 300);
      const photo = await evaluate(p, () => ({ calls: window.lab.calls.slice(), clean: !document.querySelector('.sw-root').classList.contains('sw-root--photo') }));
      check('actions', 'P saves a PNG with date and time', /^swash-\d{4}-\d{2}-\d{2}-\d{6}\.png$/.test(file), file);
      check('actions', 'everything is hidden while the picture is taken', photo.calls.includes('photo hidden=true'), photo.calls.join(', '));
      check('actions', 'and comes back afterwards', photo.clean);

      await p.keyboard.press('h');
      await settle(p, 300);
      const note = await p.locator('.sw-toast').last().textContent();
      await settle(p, 2600);
      check('actions', 'H hides the interface, the first time with a note', (await evaluate(p, () => window.lab.ui.hidden)) && note.includes('H blendet'), note);
      await p.keyboard.press('h');
      await settle(p, 200);
      check('actions', 'H brings it back', !(await evaluate(p, () => window.lab.ui.hidden)));
      await p.keyboard.press('h');
      await settle(p, 200);
      check('actions', 'the second time without the note', await evaluate(p, () => window.lab.ui.hidden));
      await p.keyboard.press('Escape');
      await settle(p, 200);
      check('actions', 'Escape brings it back as well', !(await evaluate(p, () => window.lab.ui.hidden)));

      // Shortcuts belong to the scene while a text field has the focus.
      await evaluate(p, () => { window.lab.calls.length = 0; const input = document.createElement('input'); input.id = 'field'; input.style.cssText = 'position:fixed;left:10px;top:10px'; document.body.append(input); input.focus(); });
      await p.keyboard.type('hop');
      check('actions', 'typing into a text field triggers nothing', !(await evaluate(p, () => window.lab.ui.hidden || window.lab.ui.isOpen || window.lab.calls.length > 0)) && (await p.inputValue('#field')) === 'hop');
      await context.close();
    },

    // ---------------------------------------------------------------- sound
    async sound() {
      const { context, p } = await session('sound');
      await evaluate(p, () => window.lab.allowSound(false));
      await p.mouse.click(400, 400);
      await p.mouse.click(420, 400);
      const refused = await evaluate(p, () => window.lab.calls.filter((c) => c.startsWith('sound')));
      check('sound', 'sound is asked for inside the gesture', refused[0] === 'sound active=true', refused.join(', '));
      check('sound', 'a refused start is tried again with the next gesture', refused.length >= 2);
      await evaluate(p, () => { window.lab.calls.length = 0; window.lab.allowSound(false, 600); });
      await p.mouse.click(400, 400);
      await settle(p, 100);
      const pending = (await evaluate(p, () => window.lab.calls.filter((c) => c.startsWith('sound')))).length;
      await settle(p, 700);
      await p.mouse.click(420, 400);
      await settle(p, 100);
      const again = (await evaluate(p, () => window.lab.calls.filter((c) => c.startsWith('sound')))).length;
      check('sound', 'a slow answer is awaited, one click asks once', pending === 1 && again === 2, `${pending}, then ${again}`);
      await settle(p, 700);
      await evaluate(p, () => window.lab.allowSound(true));
      await p.keyboard.press('KeyW');
      await settle(p, 50);
      const count = (await evaluate(p, () => window.lab.calls.filter((c) => c.startsWith('sound')))).length;
      await p.mouse.click(440, 400);
      await p.mouse.click(460, 400);
      const later = (await evaluate(p, () => window.lab.calls.filter((c) => c.startsWith('sound')))).length;
      check('sound', 'once it runs nobody asks again', later === count, `${count} then ${later}`);
      await context.close();
    },

    // ---------------------------------------------------------------- start screen, invitation, hint
    async start() {
      const { context, p, run } = await session('start', {}, '&start', true);
      check('start', 'nobody has touched the page yet', !(await run(() => navigator.userActivation.hasBeenActive)));
      const steps = await run(() => {
        const { ui, STEPS } = window.lab;
        const out = [];
        for (const [v, label] of STEPS) { ui.setProgress(v, label); out.push(document.querySelector('.sw-start').getAttribute('aria-valuenow')); }
        ui.setProgress(0.3);
        out.push(document.querySelector('.sw-start').getAttribute('aria-valuenow'));
        return out;
      });
      check('start', 'progress is reported and never runs backwards', steps.join() === '2,15,60,80,100,100', steps.join());
      const t0 = Date.now();
      await run(() => window.lab.ui.enter());
      check('start', 'the start screen leaves in about 3 s', near(Date.now() - t0, 3250, 700), `${Date.now() - t0} ms`);
      check('start', 'and is gone afterwards', (await run(() => document.querySelectorAll('.sw-start').length)) === 0);
      for (let i = 0; i < 40 && !(await run(() => Boolean(document.querySelector('.sw-sound.sw-note--shown')))); i++) await settle(p, 100);
      const invitation = await run(() => ({ shown: document.querySelectorAll('.sw-sound.sw-note--shown').length, text: document.querySelector('.sw-sound')?.textContent ?? '', asked: window.lab.calls.filter((c) => c.startsWith('sound')).length }));
      check('start', 'invites to hear the sea', invitation.shown === 1, invitation.text);
      check('start', 'and asks for sound only with a gesture', invitation.asked === 0, `${invitation.asked} requests`);
      await p.mouse.click(500, 400);
      const hint = await p.waitForSelector('.sw-hint.sw-note--shown', { timeout: 6000 }).then(() => true, () => false);
      const words = hint ? await p.locator('.sw-hint').textContent() : '';
      check('start', 'after the click the hint shows three controls', hint && /Umsehen.*Gehen.*Anfassen/.test(words), words);
      check('start', 'the invitation has gone', (await p.locator('.sw-sound.sw-note--shown').count()) === 0);
      const gone = await p.waitForFunction(() => !document.querySelector('.sw-hint'), null, { timeout: 11000 }).then(() => true, () => false);
      check('start', 'the hint fades by itself', gone);
      // The glass was drawn once under the start screen, so its first real opening should not stall.
      const first = await evaluate(p, async () => {
        const frames = [];
        let last = performance.now();
        const t = last;
        window.lab.ui.open('light');
        while (performance.now() - t < 1000) { await new Promise((done) => requestAnimationFrame(done)); const now = performance.now(); frames.push(now - last); last = now; }
        window.lab.ui.close();
        return Math.max(...frames);
      });
      log(`info      start     longest frame of the first opening after the start screen: ${first.toFixed(0)} ms`);
      await settle(p, 800);

      await p.goto(`${origin}/lab/ui/?lang=de&start&keep`);
      await p.waitForFunction(() => window.__ready === true, null, { timeout: 60000 });
      await evaluate(p, () => window.lab.ui.enter());
      await p.mouse.click(500, 400);
      await settle(p, 2600);
      check('start', 'the hint comes only once per browser', (await p.locator('.sw-hint').count()) === 0);
      await context.close();
    },

    // ---------------------------------------------------------------- interface and scene keep apart
    async isolation() {
      const { context, p } = await session('isolation');
      await evaluate(p, () => window.lab.ui.open('light'));
      await settle(p, 700);
      await clearScene(p);
      const panel = await p.locator('.sw-panel').boundingBox();
      await p.mouse.move(panel.x + 40, panel.y + 200);
      await p.mouse.click(panel.x + 40, panel.y + 200);
      await p.mouse.wheel(0, 120);
      await p.mouse.click(panel.x + 40, panel.y + 200, { button: 'right' });
      check('isolation', 'clicks, wheel and right click on the panel stay there', (await sceneEvents(p)).length === 0, (await sceneEvents(p)).join(' '));

      const haze = await value(p, 'haze');
      const slider = await row(p, 'Dunst').boundingBox();
      await clearScene(p);
      await p.mouse.move(panel.x - 300, slider.y + 10);
      await p.mouse.down();
      await p.mouse.move(slider.x + 60, slider.y + 10, { steps: 6 });
      await p.mouse.move(slider.x + 160, slider.y + 10, { steps: 6 });
      const underUi = await evaluate(p, () => window.lab.scene.filter((e) => e === 'pointermove').length);
      await p.mouse.up();
      const events = await sceneEvents(p);
      check('isolation', 'a scene drag passing under the panel still reaches the scene', underUi >= 10 && events.includes('pointerup'), `${underUi} moves`);
      check('isolation', 'and does not move what it passes', (await value(p, 'haze')) === haze);
      await settle(p, 100);
      check('isolation', 'the panel answers again after the drag', await evaluate(p, () => getComputedStyle(document.querySelector('.sw-view')).pointerEvents !== 'none'));

      await evaluate(p, () => window.lab.ui.close());
      await settle(p, 600);
      await clearScene(p);
      await p.mouse.click(640, 360);
      await p.mouse.wheel(0, 100);
      const sceneGets = await sceneEvents(p);
      check('isolation', 'where nothing is drawn the scene gets everything', sceneGets.includes('pointerdown') && sceneGets.includes('click') && sceneGets.includes('wheel'), sceneGets.join(' '));
      await context.close();
    },

    // ---------------------------------------------------------------- tool ring
    async ring() {
      const { context, p } = await session('ring');
      const tool = () => evaluate(p, () => window.lab.calls.filter((c) => c.startsWith('tool ')).pop() ?? '');
      const spot = (cx, cy, index) => { const a = ((index * 72 - 90) * Math.PI) / 180; return { x: cx + 80 * Math.cos(a), y: cy + 80 * Math.sin(a) }; };

      await p.mouse.click(400, 360, { button: 'right' });
      await settle(p, 350);
      check('ring', 'right click in the scene opens the ring at the pointer', await evaluate(p, () => window.lab.ui.toolRing.isOpen));
      await clearScene(p);
      const shovel = spot(400, 360, 1);
      await p.mouse.move(shovel.x, shovel.y, { steps: 4 });
      const label = await p.locator('.sw-ring__label').textContent();
      await p.mouse.click(shovel.x, shovel.y);
      await settle(p, 250);
      check('ring', 'pointing names the tool, a click picks it', (await tool()) === 'tool shovel' && label === 'Schaufel', `${label}, ${await tool()}`);
      const leaked = (await sceneEvents(p)).filter((e) => e !== 'pointerup');
      check('ring', 'the scene sees no movement or press while it is open', leaked.length === 0, leaked.join(' '));
      check('ring', 'closed after the pick', !(await evaluate(p, () => window.lab.ui.toolRing.isOpen)));

      // Long press with the button held: slide to a tool and let go.
      await p.mouse.move(700, 400);
      await p.mouse.down();
      await evaluate(p, () => window.lab.openRing(700, 400));
      const stick = spot(700, 400, 3);
      await p.mouse.move(stick.x, stick.y, { steps: 6 });
      await p.mouse.up();
      await settle(p, 250);
      check('ring', 'hold, slide and release picks', (await tool()) === 'tool stick', await tool());

      await p.mouse.click(640, 360);
      await p.keyboard.down('Tab');
      await settle(p, 100);
      const opened = await evaluate(p, () => window.lab.ui.toolRing.isOpen);
      await p.keyboard.press('ArrowRight');
      await p.keyboard.press('ArrowRight');
      await p.keyboard.up('Tab');
      await settle(p, 250);
      check('ring', 'Tab opens, arrows choose, letting go of Tab picks', opened && (await tool()) === 'tool shovel', await tool());

      await evaluate(p, () => window.lab.openRing(640, 360));
      await p.keyboard.press('5');
      check('ring', 'digits pick directly', (await tool()) === 'tool ball');
      await evaluate(p, () => { window.lab.openRing(640, 360); window.lab.calls.length = 0; });
      await p.keyboard.press('Escape');
      await settle(p, 250);
      check('ring', 'Escape closes without a pick', !(await evaluate(p, () => window.lab.ui.toolRing.isOpen)) && (await tool()) === '');
      await evaluate(p, () => window.lab.openRing(640, 360));
      await p.mouse.click(80, 80);
      await settle(p, 250);
      check('ring', 'a click far outside closes without a pick', !(await evaluate(p, () => window.lab.ui.toolRing.isOpen)) && (await tool()) === '');
      const focusBack = await evaluate(p, () => !document.querySelector('.sw-ring').contains(document.activeElement));
      check('ring', 'the focus leaves the ring with it', focusBack);

      // A gamepad: the stick points, A picks.
      await evaluate(p, () => {
        const pad = { id: 'test pad', index: 0, connected: true, mapping: 'standard', timestamp: 0, axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })) };
        window.pad = pad;
        navigator.getGamepads = () => [pad, null, null, null];
        window.lab.openRing(640, 360);
      });
      await evaluate(p, () => { window.pad.axes = [0.05, 0.95, 0, 0]; });
      await settle(p, 120);
      const pointed = await evaluate(p, () => window.lab.ui.toolRing.highlight);
      await evaluate(p, () => { window.pad.buttons[0].pressed = true; window.pad.buttons[0].value = 1; });
      await settle(p, 120);
      await evaluate(p, () => { window.pad.buttons[0].pressed = false; window.pad.buttons[0].value = 0; window.pad.axes = [0, 0, 0, 0]; });
      check('ring', 'a stick points and A picks', pointed === 2 && (await tool()) === 'tool pour', `highlight ${pointed}, ${await tool()}`);
      await evaluate(p, () => { window.lab.openRing(640, 360); window.lab.ui.toolRing.setHighlight(4); window.lab.ui.toolRing.release(); });
      check('ring', 'setHighlight and release from outside', (await tool()) === 'tool ball');
      await evaluate(p, () => window.lab.openRing(640, 360));
      await evaluate(p, () => { window.pad.buttons[1].pressed = true; });
      await settle(p, 120);
      await evaluate(p, () => { window.pad.buttons[1].pressed = false; });
      check('ring', 'B closes', !(await evaluate(p, () => window.lab.ui.toolRing.isOpen)));

      const edge = await evaluate(p, () => { window.lab.openRing(5, 5); const b = document.querySelector('.sw-ring__plate').getBoundingClientRect(); window.lab.ui.toolRing.close(); return [b.left, b.top]; });
      check('ring', 'opened at the edge it stays on the screen', edge[0] >= 0 && edge[1] >= 0, edge.map((v) => round(v, 1)).join(', '));
      const roles = await evaluate(p, () => { window.lab.openRing(640, 360); const r = [document.querySelector('.sw-ring__plate').getAttribute('role'), document.querySelectorAll('.sw-ring__item[role="menuitemradio"]').length, document.querySelector('.sw-ring__item[aria-checked="true"]')?.getAttribute('aria-label')]; window.lab.ui.toolRing.close(); return r; });
      check('ring', 'menu roles and the checked tool', roles[0] === 'menu' && roles[1] === 5 && roles[2] === 'Strandball', roles.join(', '));
      await context.close();
    },

    // ---------------------------------------------------------------- dispose
    async dispose() {
      const { context, p } = await session('dispose');
      await evaluate(p, () => { window.lab.ui.open(); window.lab.ui.dispose(); });
      await p.keyboard.press('x');
      await p.keyboard.press('h');
      await p.mouse.move(1200, 40, { steps: 3 });
      await p.mouse.click(600, 300);
      await settle(p, 300);
      check('dispose', 'dispose removes the interface and its listeners', (await p.locator('.sw-root').count()) === 0);
      await context.close();
    },

    // ---------------------------------------------------------------- touch screen
    async touch() {
      const { context, p } = await session('touch', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true });
      const cdp = await context.newCDPSession(p);
      const touch = async (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(({ x, y }) => ({ x, y })) });
      const swipe = async (from, to, steps = 8) => {
        await touch('touchStart', [from]);
        for (let i = 1; i <= steps; i++) await touch('touchMove', [{ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps }]);
        await touch('touchEnd', []);
      };
      const button = await p.locator('.sw-dock__button').boundingBox();
      check('touch', 'button is at least 40 px for a finger', button.width >= 40 && button.height >= 40, `${button.width} x ${button.height}`);
      await p.tap('.sw-dock__button');
      await settle(p, 800);
      check('touch', 'a tap opens the settings', await evaluate(p, () => window.lab.ui.isOpen));
      // Measured where a finger lands: how far from its centre each target still answers.
      const small = new Set();
      for (const id of ['light', 'sea', 'water', 'sound', 'view', 'graphics']) {
        await evaluate(p, (g) => window.lab.ui.open(g), id);
        await settle(p, 250);
        for (const found of await evaluate(p, () => {
          const body = document.querySelector('.sw-panel .sw-body').getBoundingClientRect();
          const owns = (el, x, y) => { const hit = document.elementFromPoint(x, y); return hit !== null && el.contains(hit); };
          const reach = (el, x, y, dx, dy) => { let d = 0; while (d < 60 && owns(el, x + dx * (d + 0.5), y + dy * (d + 0.5))) d += 0.5; return d; };
          return [...document.querySelectorAll('.sw-panel button, .sw-panel [role="slider"]')]
            .filter((el) => el.offsetParent && getComputedStyle(el).visibility !== 'hidden')
            .flatMap((el) => {
              const b = el.getBoundingClientRect();
              if (el.closest('.sw-body') && (b.top < body.top || b.bottom > body.bottom)) return [];
              const x = b.x + b.width / 2;
              const y = b.y + b.height / 2;
              const name = el.getAttribute('aria-label') || el.textContent.trim().slice(0, 14);
              if (!owns(el, x, y)) return [`${name} covered`];
              const width = reach(el, x, y, -1, 0) + reach(el, x, y, 1, 0);
              const height = reach(el, x, y, 0, -1) + reach(el, x, y, 0, 1);
              return width < 39.5 || height < 39.5 ? [`${name} ${width.toFixed(1)} x ${height.toFixed(1)}`] : [];
            });
        })) small.add(found);
      }
      check('touch', 'every target of the panel answers on at least 40 x 40 px', small.size === 0, [...small].join(', ') || 'six groups');
      await p.tap('.sw-tab >> text=Licht');
      await settle(p, 300);
      check('touch', 'a tap on a narrow tab selects it', await evaluate(p, () => document.querySelector('.sw-tab[aria-selected="true"]').textContent === 'Licht'));

      const haze = row(p, 'Dunst');
      const box = await haze.boundingBox();
      const line = await haze.locator('.sw-line').boundingBox();
      const start = await value(p, 'haze');
      await swipe({ x: box.x + 60, y: box.y + 12 }, { x: box.x + 140, y: box.y + 12 });
      const moved = await value(p, 'haze');
      check('touch', 'a finger drags the slider by its distance', moved > start + 0.15 && near(moved, start + 80 / line.width, 0.06), `${start} to ${moved}`);
      await touch('touchStart', [{ x: line.x + line.width * 0.9, y: line.y + 2 }]);
      await touch('touchEnd', []);
      await settle(p, 400);
      check('touch', 'a tap on the line goes there', near(await value(p, 'haze'), 0.9, 0.03), `${await value(p, 'haze')}`);
      const before = await value(p, 'haze');
      await swipe({ x: box.x + 100, y: box.y + 12 }, { x: box.x + 104, y: box.y + 60 });
      await settle(p, 300);
      check('touch', 'an upright swipe changes nothing', (await value(p, 'haze')) === before);

      await evaluate(p, () => window.lab.ui.close());
      await settle(p, 600);
      await touch('touchStart', [{ x: 195, y: 600 }]);
      await evaluate(p, () => window.lab.openRing(195, 600));
      const centre = await evaluate(p, () => { const b = document.querySelector('.sw-ring__plate').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
      const a = ((4 * 72 - 90) * Math.PI) / 180;
      const ball = { x: centre.x + 80 * Math.cos(a), y: centre.y + 80 * Math.sin(a) };
      for (let i = 1; i <= 6; i++) await touch('touchMove', [{ x: 195 + ((ball.x - 195) * i) / 6, y: 600 + ((ball.y - 600) * i) / 6 }]);
      await touch('touchEnd', []);
      await settle(p, 250);
      const picked = await evaluate(p, () => window.lab.calls.filter((c) => c.startsWith('tool ')).pop());
      check('touch', 'long press, slide and lift picks a tool', picked === 'tool ball', picked);
      await evaluate(p, () => window.lab.openRing(195, 600));
      const shovelAngle = ((72 - 90) * Math.PI) / 180;
      const shovel = { x: centre.x + 80 * Math.cos(shovelAngle), y: centre.y + 80 * Math.sin(shovelAngle) };
      await touch('touchStart', [shovel]);
      await touch('touchEnd', []);
      await settle(p, 250);
      check('touch', 'a tap on a tool picks it', (await evaluate(p, () => window.lab.calls.filter((c) => c.startsWith('tool ')).pop())) === 'tool shovel');
      await context.close();
    },

    // ---------------------------------------------------------------- reduced motion
    async calm() {
      const { context, p } = await session('calm', { reducedMotion: 'reduce' }, '&start');
      const t0 = Date.now();
      await evaluate(p, () => window.lab.ui.enter());
      check('calm', 'start screen leaves quickly', Date.now() - t0 < 1200, `${Date.now() - t0} ms`);
      const jump = await evaluate(p, async () => {
        window.lab.ui.open('light');
        await new Promise((r) => requestAnimationFrame(r));
        return [document.querySelector('.sw-dock__glass').getBoundingClientRect().width, document.querySelector('.sw-panel').getBoundingClientRect().width];
      });
      check('calm', 'the glass takes its size without movement', near(jump[0], jump[1], 1), jump.map((v) => round(v, 1)).join(' vs '));
      await context.close();
    },
  };

  for (const name of PARTS) {
    if (!only.includes(name)) continue;
    try { await parts[name](); } catch (error) { check(name, 'ran to the end', false, error.message.split('\n')[0]); }
  }
  await ruler.close();
  const failed = results.filter((r) => !r.ok);
  log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  if (failed.length) throw new Error(`${failed.length} check(s) failed: ${failed.map((r) => `${r.part}: ${r.name}`).join('; ')}`);
};
