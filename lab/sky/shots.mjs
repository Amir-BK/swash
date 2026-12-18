/**
 * Capture set of the sky lab:
 *   node tools/shot.mjs --url lab/sky/ --script lab/sky/shots.mjs [--only hero,day]
 */
const OUT = 'shots/sky';

const SETS = {
  async hero({ page, shot }) {
    await page.evaluate(async () => { lab.reset(); lab.camera({ yaw: 262, pitch: 3, fov: 61, height: 1.7 }); lab.look({ probes: true, glare: 0.05, roughness: 0, exposure: 0, raw: 0 }); await lab.draw(); });
    await shot(`${OUT}/hero.png`);
  },
  async day({ page, shot }) {
    await page.evaluate(async () => {
      lab.reset();
      lab.look({ probes: true, glare: 0.04, roughness: 0.12, exposure: 0 });
      lab.camera({ pitch: 6, fov: 75, height: 1.7, yaw: 270 });
      await lab.day([-6, -3, 0.5, 4, 15, 50, 85, 50, 15, 4, 0.5, -3, -6], { azimuths: [100, 101, 102, 104, 110, 130, 180, 235, 250, 256, 258, 259, 260] });
    });
    await shot(`${OUT}/day.png`);
  },
  async dusk({ page, shot }) {
    await page.evaluate(async () => {
      lab.reset();
      lab.look({ probes: false, roughness: 0.12, exposure: 0 });
      lab.camera({ pitch: 12, fov: 75, height: 1.7, yaw: 262 });
      await lab.day([10, 6, 3, 1, 0, -1, -2, -3, -4, -5, -6, -9], {});
    });
    await shot(`${OUT}/dusk.png`);
  },
  async grid({ page, shot }) {
    const path = [[-6, 102], [-2, 104], [3, 107], [12, 112], [30, 125], [60, 160], [75, 200], [50, 222], [25, 236], [10.3, 246], [2, 252], [-1, 254], [-3, 255], [-6, 257], [-9, 259], [-15, 262]];
    for (const [name, yaw, haze] of [['grid_sea', 262, 0.3], ['grid_land', 82, 0.3]]) {
      await page.evaluate(async ([p, y, h]) => {
        lab.reset();
        lab.set({ haze: h, moon: 25, moonAzimuth: 290 });
        lab.look({ probes: true, roughness: 0.15, exposure: 0 });
        lab.camera({ pitch: 8, fov: 61, height: 1.7, yaw: y });
        await lab.day(p.map((v) => v[0]), { azimuths: p.map((v) => v[1]), columns: 4 });
      }, [path, yaw, haze]);
      await shot(`${OUT}/${name}.png`);
    }
  },
  async night({ page, shot }) {
    await page.evaluate(async () => {
      lab.reset();
      lab.set({ sun: -20, azimuth: 250, moon: 24, moonAzimuth: 285, haze: 0.25 });
      lab.look({ probes: true, glare: 0.04, roughness: 0.12, exposure: 0 });
      lab.camera({ pitch: 12, fov: 61, height: 1.7, yaw: 270 });
      await lab.draw();
    });
    await shot(`${OUT}/night_moon.png`);
    await page.evaluate(async () => { lab.set({ moon: -30 }); await lab.draw(); });
    await shot(`${OUT}/night_stars.png`);
    await page.evaluate(async () => { lab.set({ sun: -6, azimuth: 262 }); await lab.draw(); });
    await shot(`${OUT}/twilight.png`);
  },
  async clouds({ page, shot }) {
    for (const [name, cover, sun] of [['light', 0.25, 10.3], ['more', 0.6, 10.3], ['noon', 0.4, 55], ['sunset', 0.5, -1.2]]) {
      await page.evaluate(async ([c, s]) => {
        lab.reset();
        lab.set({ clouds: c, sun: s, time: 100 });
        lab.look({ probes: true, glare: 0.04, roughness: 0, exposure: 0 });
        lab.camera({ pitch: 14, fov: 61, height: 1.7, yaw: 262 });
        await lab.draw();
      }, [cover, sun]);
      await shot(`${OUT}/cirrus_${name}.png`);
    }
  },
  async haze({ page, shot }) {
    for (const haze of [0, 0.2, 0.46, 0.7, 1]) {
      await page.evaluate(async (h) => {
        lab.reset();
        lab.set({ haze: h });
        lab.look({ probes: true, glare: 0.04, roughness: 0.1, exposure: 0 });
        lab.camera({ pitch: 4, fov: 61, height: 1.7, yaw: 262 });
        await lab.draw();
      }, haze);
      await shot(`${OUT}/haze_${haze}.png`);
    }
  },
};

export default async function run(tools) {
  const only = typeof tools.args.only === 'string' ? tools.args.only.split(',') : Object.keys(SETS);
  for (const name of only) await SETS[name](tools);
}
