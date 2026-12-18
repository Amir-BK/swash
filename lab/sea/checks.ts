/**
 * Numeric checks of the sea floor and the sea field solver (docs/notes/ocean-scales.md 5): the sea floor against its
 * promises, the field solver against analytic floors, and the cay's field with timings. Every check
 * returns plain numbers and a pass flag; plots go to `plots` for the page.
 */
import { DOMAIN } from '../../src/app/contracts.ts';
import { downloadFloats } from '../../src/gpu/download.ts';
import { LongWaves, SHELF_DEPTH } from '../../src/ocean/longwaves.ts';
import { CAY_AXES, CAY_CENTRE, SEA_CELLS, SEA_FAR_DEPTH, SEA_SIZE, type SeaBar, type SeaFloor } from '../../src/ocean/SeaFloor.ts';
import { SEA_BREAKING, SEA_SHORE, SeaField, seaCells, seaComponents, seaDispersion, seaFarDepth, type SeaComponent, type SeaFieldOptions, type SeaGridDesc } from '../../src/ocean/SeaField.ts';
import { homma } from './homma.ts';

export interface Series { name: string; points: [number, number][]; dash?: boolean }
export interface Plot { title: string; x: string; y: string; series: Series[]; marks?: number[]; log?: boolean }
/** A picture for the map: rgba per cell (re, im, value, elevation) over `size` metres around the origin. */
export interface FieldPicture { data: Float32Array; n: number; size: number; scale: number }

export const plots: Record<string, Plot[]> = {};
export const pictures: Record<string, FieldPicture> = {};

const smoothstep = (a: number, b: number, x: number) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
const round = (v: number, d = 4) => Number(v.toPrecision(d));
const TAU = 2 * Math.PI;

// ---------------------------------------------------------------------------------------------------
// Step 2: the floor

export async function floorChecks(floor: SeaFloor, baked: Float32Array, rebake: () => Promise<Float32Array>) {
  const half = DOMAIN / 2;
  const n = floor.cells;
  const cell = floor.size / n;
  const at = (i: number) => (i + 0.5) * cell - floor.size / 2;

  // Inside the square: sea_floor is island_height, at random points and in the baked cells.
  const inside: number[] = [];
  for (let k = 0; k < 40000; k++) inside.push((Math.random() * 2 - 1) * half, (Math.random() * 2 - 1) * half);
  for (let k = 0; k <= 288; k++) inside.push(-half + (k / 288) * 2 * half, -half, -half + (k / 288) * 2 * half, half, -half, -half + (k / 288) * 2 * half, half, -half + (k / 288) * 2 * half);
  const r1 = await floor.probe(new Float32Array(inside));
  let insideMax = 0;
  for (let k = 0; k < r1.length; k += 2) insideMax = Math.max(insideMax, Math.abs(r1[k] - r1[k + 1]));
  const cellPts: number[] = [];
  const cellIdx: number[] = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) if (Math.abs(at(i)) < half && Math.abs(at(j)) < half) { cellPts.push(at(i), at(j)); cellIdx.push(j * n + i); }
  const r2 = await floor.probe(new Float32Array(cellPts));
  let bakedInside = 0;
  cellIdx.forEach((c, k) => { bakedInside = Math.max(bakedInside, Math.abs(baked[c] - r2[k * 2 + 1])); });

  // Flat beyond the flat radius.
  const flatAt = floor.settings.flat;
  const ring: number[] = [];
  for (const r of [flatAt, flatAt + 5, 200, 230, 256, 300, 360]) for (let k = 0; k < 720; k++) ring.push(r * Math.cos((k * TAU) / 720), r * Math.sin((k * TAU) / 720));
  const r3 = await floor.probe(new Float32Array(ring));
  let flatMax = 0;
  for (let k = 0; k < r3.length; k += 2) flatMax = Math.max(flatMax, Math.abs(r3[k] + SEA_FAR_DEPTH));
  let flatBaked = 0;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) if (Math.hypot(at(i), at(j)) >= flatAt) flatBaked = Math.max(flatBaked, Math.abs(baked[j * n + i] + SEA_FAR_DEPTH));

  // The square's edge: just inside against just outside, and the slope across.
  const edge: number[] = [];
  const e = 5e-4;
  for (let k = 0; k <= 576; k++) {
    const t = -half + (k / 576) * 2 * half;
    for (const s of [-1, 1]) {
      edge.push(t, s * (half - e), t, s * (half + e));
      edge.push(s * (half - e), t, s * (half + e), t);
    }
  }
  const r4 = await floor.probe(new Float32Array(edge));
  let jump = 0;
  for (let k = 0; k < r4.length; k += 4) jump = Math.max(jump, Math.abs(r4[k] - r4[k + 2]));
  const across: number[] = [];
  for (let k = 0; k <= 288; k++) {
    const t = -half + (k / 288) * 2 * half;
    for (const s of [-1, 1]) across.push(t, s * (half - 1), t, s * (half + 1), s * (half - 1), t, s * (half + 1), t);
  }
  const r5 = await floor.probe(new Float32Array(across));
  let edgeSlope = 0;
  for (let k = 0; k < r5.length; k += 4) edgeSlope = Math.max(edgeSlope, Math.abs(r5[k] - r5[k + 2]) / 2);

  // The bar: along rays from the cay's centre, its crest depth and its distance off the shoreline.
  const bar = floor.settings.bar;
  const ray = async (angle: number, from: number, to: number, step = 0.05) => {
    const u = [Math.sin(angle), -Math.cos(angle)];
    const support = Math.hypot(CAY_AXES[0] * u[0], CAY_AXES[1] * u[1]);
    const pts: number[] = [];
    for (let s = from; s <= to; s += step) pts.push(CAY_CENTRE[0] + (support + s) * u[0], CAY_CENTRE[1] + (support + s) * u[1]);
    const r = await floor.probe(new Float32Array(pts));
    const out: [number, number][] = [];
    for (let k = 0; k < r.length; k += 2) out.push([from + (k / 2) * step, r[k]]);
    return out;
  };
  const crest = (profile: [number, number][]) => {
    let best = profile[0];
    let peaks = 0;
    for (let k = 1; k < profile.length - 1; k++) {
      if (profile[k][1] > best[1]) best = profile[k];
      if (profile[k][1] > profile[k - 1][1] + 1e-6 && profile[k][1] >= profile[k + 1][1]) peaks++;
    }
    return { depth: -best[1], distance: best[0], peaks };
  };
  // From 50 m off the shoreline on, every ray is clear of the run from the square's edge.
  const rays = [];
  for (const angle of [-1.2, -0.6, -0.2, 0, 0.9, 1.2]) {
    const c = crest(await ray(angle, 50, 110));
    rays.push({ angle, crestDepth: round(c.depth, 5), crestDistance: round(c.distance, 5), peaks: c.peaks });
  }
  const gapProfile = await ray(bar.gapAngle, 50, 110);
  const front = await ray(0, -5, 150, 0.5);
  const frontGap = await ray(bar.gapAngle, -5, 150, 0.5);

  // Without the bar: no crest anywhere, the same floor through the gap and away from the bar.
  floor.set({ bar: { ...bar, on: false } });
  const plain = await rebake();
  const frontPlain = await ray(0, -5, 150, 0.5);
  const plainRays = await Promise.all([-1.2, -0.6, -0.2, 0, 0.9, 1.2].map(async (a) => crest(await ray(a, 50, 110)).peaks));
  const gapPlain = await ray(bar.gapAngle, 50, 110);
  let gapDiff = 0;
  gapProfile.forEach((p, k) => { gapDiff = Math.max(gapDiff, Math.abs(p[1] - gapPlain[k][1])); });
  let offDiff = 0;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = at(i), z = at(j);
    const r = Math.hypot(x - CAY_CENTRE[0], z - CAY_CENTRE[1]);
    if (r > 150 || Math.max(Math.abs(x), Math.abs(z)) <= half) offDiff = Math.max(offDiff, Math.abs(plain[j * n + i] - baked[j * n + i]));
  }
  floor.set({ bar: { ...bar, on: true } });
  await rebake();

  // Sections for the plots.
  const section = async (fromP: [number, number], toP: [number, number], count: number, coord: (x: number, z: number) => number) => {
    const pts: number[] = [];
    for (let k = 0; k <= count; k++) pts.push(fromP[0] + ((toP[0] - fromP[0]) * k) / count, fromP[1] + ((toP[1] - fromP[1]) * k) / count);
    const r = await floor.probe(new Float32Array(pts));
    const out: [number, number][] = [];
    for (let k = 0; k <= count; k++) out.push([coord(pts[k * 2], pts[k * 2 + 1]), r[k * 2]]);
    return out;
  };
  const cx = CAY_CENTRE[0], cz = CAY_CENTRE[1];
  plots.floor = [
    {
      title: `Floor across the cay (x = ${cx} m), sea toward -z`, x: 'z (m)', y: 'height (m)',
      series: [{ name: 'x = 1', points: await section([cx, -256], [cx, 256], 1024, (_x, z) => z) }],
      marks: [-half, half],
    },
    {
      title: `Floor along the cay (z = ${cz} m)`, x: 'x (m)', y: 'height (m)',
      series: [{ name: 'z = 9.5', points: await section([-256, cz], [256, cz], 1024, (x) => x) }],
      marks: [-half, half],
    },
    {
      title: 'Seaward of the cay: bar, gap, no bar', x: 'off the shoreline (m)', y: 'height (m)',
      series: [{ name: 'bar', points: front }, { name: 'through the gap', points: frontGap }, { name: 'bar off', points: frontPlain }],
      marks: [bar.distance],
    },
  ];

  const pass = {
    inside: insideMax <= 1e-3 && bakedInside <= 1e-3,
    flat: flatMax <= 1e-3 && flatBaked <= 1e-3,
    edge: jump <= 0.01,
    bar: rays.every((r) => r.peaks === 1 && Math.abs(r.crestDepth - bar.crest) <= 0.01 && Math.abs(r.crestDistance - bar.distance) <= 0.5),
    gap: gapDiff <= 1e-3,
    barOff: plainRays.every((p) => p === 0) && offDiff <= 1e-3,
  };
  return {
    insideMaxMm: round(insideMax * 1000), bakedInsideMaxMm: round(bakedInside * 1000),
    flatMaxMm: round(flatMax * 1000), flatBakedMaxMm: round(flatBaked * 1000),
    edgeJumpMm: round(jump * 1000), edgeSlopeMax: round(edgeSlope),
    bar: { set: { crest: bar.crest, distance: bar.distance }, rays, gapAgainstNoBarMm: round(gapDiff * 1000), off: { peaksPerRay: plainRays, maxDiffAwayMm: round(offDiff * 1000) } },
    pass,
  };
}

// ---------------------------------------------------------------------------------------------------
// Step 3: the solver on analytic floors

async function makeField(device: GPUDevice, desc: SeaGridDesc, comps: SeaComponent[], options: SeaFieldOptions, cells: Float32Array): Promise<SeaField> {
  device.pushErrorScope('validation');
  let f: SeaField | null = null;
  let thrown: unknown = null;
  try {
    f = new SeaField(device, desc, comps, options);
    f.setCells(cells);
  } catch (e) {
    thrown = e;
  }
  const err = await device.popErrorScope();
  if (thrown || err) {
    f?.destroy();
    throw thrown ?? new Error(`sea field: ${err!.message}`);
  }
  return f!;
}

/** Largest and rms change of Z over one iteration, relative to each component's amplitude. */
async function change(f: SeaField): Promise<{ max: number; rms: number }> {
  const a = await f.readScattered();
  await f.run(1, 1);
  const b = await f.readScattered();
  const per = f.desc.nx * f.desc.nz;
  let max = 0, sum = 0;
  for (let q = 0; q < a.length; q += 2) {
    const amp = f.info[Math.floor(q / 2 / per)].amp;
    const d = Math.hypot(b[q] - a[q], b[q + 1] - a[q + 1]) / amp;
    if (d > max) max = d;
    sum += d * d;
  }
  return { max, rms: Math.sqrt(sum / (a.length / 2)) };
}

/** Iterates until the largest change per iteration is below tol, or up to `most` iterations. */
async function settle(f: SeaField, most: number, tol: number, every = 100) {
  const history: [number, number, number][] = [];
  let last = { max: Infinity, rms: Infinity };
  while (f.iterations < most) {
    await f.run(every - 1);
    last = await change(f);
    history.push([f.iterations, last.max, last.rms]);
    if (last.max < tol) break;
  }
  return { iterations: f.iterations, converged: last.max < tol, change: round(last.max, 3), rms: round(last.rms, 3), history };
}

function stripCells(nx: number, nz: number, dx: number, depth: (x: number) => number, sponge: (x: number) => number, shore: (x: number, h: number) => number): Float32Array {
  const out = new Float32Array(nx * nz * 4);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const x = (i + 0.5) * dx;
    const c = j * nx + i;
    const h = depth(x);
    out[c * 4] = h;
    out[c * 4 + 1] = sponge(x);
    out[c * 4 + 2] = shore(x, h);
  }
  return out;
}

const unwrap = (a: number[]) => {
  const o = [a[0]];
  for (let i = 1; i < a.length; i++) { let d = a[i] - a[i - 1]; d -= TAU * Math.round(d / TAU); o.push(o[i - 1] + d); }
  return o;
};
const shoreLoss = (h: number) => SEA_SHORE.rate * (1 - smoothstep(0, SEA_SHORE.depth, h));

export async function benchChecks(device: GPUDevice, show: (key: string, picture: FieldPicture) => void) {
  const out: Record<string, unknown> = {};
  const fail = (name: string, e: unknown) => { out[name] = { error: String((e as Error)?.stack ?? e) }; };
  const pass: Record<string, boolean> = {};
  const H = SEA_FAR_DEPTH, SHELF = SHELF_DEPTH, dx = 2;
  const periods = [5.8, 7.7, 10];
  plots.bench = [];

  // 1. Flat floor, the field's own geometry and the default swell: nothing to scatter.
  try {
    const n = SEA_CELLS;
    const comps = seaComponents(new LongWaves(device), H);
    const cells = new Float32Array(n * n * 4);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const r = Math.hypot((i + 0.5) * dx - SEA_SIZE / 2, (j + 0.5) * dx - SEA_SIZE / 2);
      const t = Math.min(Math.max((r - 200) / 56, 0), 1);
      cells.set([H, 2.5 * t * t, 0, 0], (j * n + i) * 4);
    }
    const f = await makeField(device, { nx: n, nz: n, dx, x0: -SEA_SIZE / 2, z0: -SEA_SIZE / 2 }, comps, { hFar: H }, cells);
    await f.run(600);
    const s = await f.readScattered();
    let scattered = 0, exact = 0;
    for (let c = 0; c < comps.length; c++) {
      const w = f.info[c];
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const x = (i + 0.5) * dx - SEA_SIZE / 2, z = (j + 0.5) * dx - SEA_SIZE / 2;
        if (Math.hypot(x, z) > 200) continue;
        const q = (c * n * n + j * n + i) * 2;
        scattered = Math.max(scattered, Math.hypot(s[q], s[q + 1]) / w.amp);
        const tot = f.total(s, c, i, j);
        const ph = w.k * (w.dir[0] * x + w.dir[1] * z);
        exact = Math.max(exact, Math.hypot(tot[0] - w.amp * Math.cos(ph), tot[1] - w.amp * Math.sin(ph)) / w.amp);
      }
    }
    f.destroy();
    out.flat = { iterations: 600, scatteredMax: round(scattered, 3), againstContinuousWave: round(exact, 3) };
    pass.flat = scattered < 1e-3;
  } catch (e) { fail('flat', e); }

  // 2. and 3. A plane slope from 11.2 to 2.2 m (1:25), head-on and at 30 degrees.
  const x0s = 250, x1s = x0s + (H - SHELF) * 25;
  const slopeDepth = (x: number) => (x < x0s ? H : x > x1s ? SHELF : H + ((SHELF - H) * (x - x0s)) / (x1s - x0s));
  const slopeCells = (nx: number, nz: number) => stripCells(nx, nz, dx, slopeDepth, (x) => 2.5 * Math.max(0, 1 - x / 150) ** 2, (x) => 0.5 * Math.max(0, (x - 760) / 264) ** 2);
  const kIntegral = (omega: number, kz: number, a: number, b: number) => {
    const steps = Math.max(8, Math.ceil((b - a) / 0.25));
    const g = (x: number) => Math.sqrt(Math.max(seaDispersion(omega, slopeDepth(x)).k ** 2 - kz * kz, 0));
    let s = 0;
    const hstep = (b - a) / steps;
    for (let k = 0; k < steps; k++) { const xa = a + k * hstep; s += (hstep / 6) * (g(xa) + 4 * g(xa + hstep / 2) + g(xa + hstep)); }
    return s;
  };
  try {
    const nx = 512, nz = 8;
    const comps = periods.map((T) => ({ omega: TAU / T, dir: [1, 0] as [number, number], amp: 1 }));
    const f = await makeField(device, { nx, nz, dx, x0: 0, z0: 0, wrapZ: true }, comps, { hFar: H, breaking: false }, slopeCells(nx, nz));
    const st = await settle(f, 5000, 1e-4);
    const s = await f.readScattered();
    const rows = [];
    const series: Series[] = [];
    for (let c = 0; c < comps.length; c++) {
      const omega = comps[c].omega;
      const amp: number[] = [], ph: number[] = [];
      for (let i = 0; i < nx; i++) { const z = f.total(s, c, i, 0); amp.push(Math.hypot(z[0], z[1])); ph.push(Math.atan2(z[1], z[0])); }
      const uph = unwrap(ph);
      const far = seaDispersion(omega, H);
      const iref = Math.round(210 / dx - 0.5);
      let worstAmp = 0, worstPhase = 0, lo = Infinity, hi = 0;
      const pts: [number, number][] = [];
      for (let i = 0; i < nx; i++) {
        const x = (i + 0.5) * dx;
        const d = seaDispersion(omega, slopeDepth(x));
        const theory = Math.sqrt((far.n * far.c) / (d.n * d.c));
        if (x > 200 && x < 750) pts.push([x, amp[i] / theory]);
        if (x < x1s + 20 || x > 740) continue;
        worstAmp = Math.max(worstAmp, Math.abs(amp[i] / theory - 1));
        lo = Math.min(lo, amp[i] / theory); hi = Math.max(hi, amp[i] / theory);
        worstPhase = Math.max(worstPhase, Math.abs(uph[i] - uph[iref] - kIntegral(omega, 0, (iref + 0.5) * dx, x)));
      }
      series.push({ name: `T ${(TAU / omega).toFixed(1)} s`, points: pts });
      rows.push({ period: round(TAU / omega, 3), shoaling: round(Math.sqrt((far.n * far.c) / (seaDispersion(omega, SHELF).n * seaDispersion(omega, SHELF).c))), amplitudeErrorMax: round(worstAmp, 3), meanOverTheory: round((lo + hi) / 2, 5), phaseErrorMaxRad: round(worstPhase, 3) });
    }
    f.destroy();
    plots.bench.push({ title: 'Slope 11.2 to 2.2 m head-on: amplitude over flux conservation', x: 'x (m)', y: '|Z| / theory', series, marks: [x0s, x1s] });
    out.slope = { settle: { iterations: st.iterations, change: st.change }, rows };
    pass.slope = rows.every((r) => r.amplitudeErrorMax <= 0.03 && r.phaseErrorMaxRad <= 0.1);
  } catch (e) { fail('slope', e); }
  try {
    const nx = 512, nz = 71;
    const kz = TAU / (nz * dx);
    const omega = TAU / 7.7;
    const f = await makeField(device, { nx, nz, dx, x0: 0, z0: 0, wrapZ: true }, [{ omega, dir: [1, 0], amp: 1, kz }], { hFar: H, breaking: false }, slopeCells(nx, nz));
    const st = await settle(f, 6000, 1e-4, 500);
    const s = await f.readScattered();
    // Wavenumber along x on the shelf from the phase, fitted over every row.
    let sx = 0, sy = 0, sxx = 0, sxy = 0, m = 0;
    for (let j = 0; j < nz; j++) {
      const ph: number[] = [];
      const xs: number[] = [];
      for (let i = 0; i < nx; i++) { const x = (i + 0.5) * dx; if (x > x1s + 20 && x < 740) { const z = f.total(s, 0, i, j); ph.push(Math.atan2(z[1], z[0])); xs.push(x); } }
      const u = unwrap(ph);
      for (let k = 0; k < u.length; k++) { sx += xs[k]; sy += u[k] - u[0]; sxx += xs[k] ** 2; sxy += xs[k] * (u[k] - u[0]); m++; }
    }
    const kx = (m * sxy - sx * sy) / (m * sxx - sx * sx);
    const kShelf = seaDispersion(omega, SHELF).k;
    const kFar = f.info[0].k;
    const snell = (Math.asin(kz / kShelf) * 180) / Math.PI;
    const measured = (Math.atan2(kz, kx) * 180) / Math.PI;
    f.destroy();
    out.oblique = { settle: { iterations: st.iterations, change: st.change }, farDeg: round((Math.asin(kz / kFar) * 180) / Math.PI), shelfSnellDeg: round(snell), shelfMeasuredDeg: round(measured), errorDeg: round(measured - snell, 3) };
    pass.oblique = Math.abs(measured - snell) <= 2;
  } catch (e) { fail('oblique', e); }

  // 4. Diffraction: Homma's island, long waves, a wall of 30 m on a shoal of 90 m, k0 a = 1.32.
  try {
    const n = 512, a = 30, b = 90, h0 = 12;
    const omega = 0.04405 * Math.sqrt(9.81 * h0);
    const size = n * dx;
    const cells = new Float32Array(n * n * 4);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const x = (i + 0.5) * dx - size / 2, z = (j + 0.5) * dx - size / 2, r = Math.hypot(x, z);
      const t = Math.min(Math.max((r - 300) / (size / 2 - 300), 0), 1);
      cells.set([r < a ? -1e4 : r < b ? h0 * (r / b) ** 2 : h0, 2.5 * t * t, 0, 0], (j * n + i) * 4);
    }
    const f = await makeField(device, { nx: n, nz: n, dx, x0: -size / 2, z0: -size / 2 }, [{ omega, dir: [1, 0], amp: 1 }], { hFar: h0, longWave: true, walls: true, breaking: false }, cells);
    const st = await settle(f, 10000, 3e-4, 500);
    const s = await f.readScattered();
    const ref = homma(a, b, h0, omega);
    const ampAt = (x: number, z: number) => {
      const u = (x + size / 2) / dx - 0.5, v = (z + size / 2) / dx - 0.5;
      const i = Math.floor(u), j = Math.floor(v), fu = u - i, fv = v - j;
      const A = (ii: number, jj: number) => { const t = f.total(s, 0, ii, jj); return Math.hypot(t[0], t[1]); };
      return (A(i, j) * (1 - fu) + A(i + 1, j) * fu) * (1 - fv) + (A(i, j + 1) * (1 - fu) + A(i + 1, j + 1) * fu) * fv;
    };
    const sections: Record<string, [number, number, number][]> = {
      'ring r = 34 m': Array.from({ length: 37 }, (_, k) => { const t = (k * 5 * Math.PI) / 180; return [34 * Math.cos(t), 34 * Math.sin(t), k * 5] as [number, number, number]; }),
      'x axis': [...Array.from({ length: 55 }, (_, k) => -250 + k * 4), ...Array.from({ length: 55 }, (_, k) => 34 + k * 4)].map((x) => [x, 0, x] as [number, number, number]),
      'lee, x = 100 m': Array.from({ length: 81 }, (_, k) => [100, -160 + k * 4, -160 + k * 4] as [number, number, number]),
    };
    const rows = [];
    for (const [name, pts] of Object.entries(sections)) {
      let worst = 0, sum = 0, top = 0;
      const num: [number, number][] = [], ana: [number, number][] = [];
      for (const [x, z, coord] of pts) {
        const r = Math.hypot(...ref.eta(x, z));
        const v = ampAt(x, z);
        top = Math.max(top, r);
        num.push([coord, v]);
        ana.push([coord, r]);
      }
      for (let k = 0; k < num.length; k++) { const d = Math.abs(num[k][1] - ana[k][1]); worst = Math.max(worst, d); sum += d * d; }
      rows.push({ section: name, worstOverPeak: round(worst / top, 3), rmsOverPeak: round(Math.sqrt(sum / num.length) / top, 3), peak: round(top) });
      if (name.startsWith('ring')) plots.bench.push({ title: "Homma's island: |eta| around the wall, r = 34 m", x: 'angle from the lee (deg)', y: '|eta| / incident', series: [{ name: 'field', points: num }, { name: 'Homma (exact)', points: ana, dash: true }] });
    }
    // A picture of the amplitude for the map.
    const data = new Float32Array(n * n * 4);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const c = j * n + i;
      const t = f.total(s, 0, i, j);
      data.set([t[0], t[1], cells[c * 4] < -100 ? -1 : Math.hypot(t[0], t[1]), t[0]], c * 4);
    }
    show('homma', { data, n, size, scale: 4.5 });
    f.destroy();
    out.homma = { k0a: round(ref.k0 * a), terms: ref.terms, settle: { iterations: st.iterations, change: st.change }, rows };
    pass.homma = rows.every((r) => r.worstOverPeak <= 0.15);
  } catch (e) { fail('homma', e); }

  // 5. Breaking on a 1:30 slope: one regular wave of 1 m, then a set of 12 with 1.4 m significant.
  try {
    const nx = 256, nz = 8, toe = 160;
    const depth = (x: number) => (x < toe ? H : H - (x - toe) / 30);
    const cells = stripCells(nx, nz, dx, depth, (x) => 2.5 * Math.max(0, 1 - x / 120) ** 2, (_x, h) => shoreLoss(h));
    const rows = [];
    const swell = new LongWaves(device);
    swell.set({ height: 1.4 });
    const set = seaComponents(swell, H).map((c) => ({ omega: c.omega, dir: [1, 0] as [number, number], amp: c.amp }));
    const series: Series[] = [];
    for (const [name, comps] of [['regular, H 1 m', [{ omega: TAU / 7.7, dir: [1, 0] as [number, number], amp: 0.5 }]], ['set of 12, Hs 1.4 m', set]] as const) {
      const f = await makeField(device, { nx, nz, dx, x0: 0, z0: 0, wrapZ: true }, [...comps], { hFar: H }, cells);
      const st = await settle(f, 5000, 1e-4);
      const s = await f.readScattered();
      const D = await f.readBreaking();
      let best = 0, bestX = 0, bestH = 0;
      const pts: [number, number][] = [];
      for (let i = 0; i < nx; i++) {
        const x = (i + 0.5) * dx, h = depth(x);
        let sum = 0;
        for (let c = 0; c < comps.length; c++) { const t = f.total(s, c, i, 0); sum += Math.hypot(t[0], t[1]); }
        if (h > 0.3) { pts.push([x, (2 * sum) / h]); if ((2 * sum) / h > best) { best = (2 * sum) / h; bestX = x; bestH = h; } }
      }
      let lo = Infinity, hi = 0;
      for (let i = 0; i < nx; i++) { const x = (i + 0.5) * dx; if (x > 125 && x < toe) { const t = f.total(s, 0, i, 0); const v = Math.hypot(t[0], t[1]); lo = Math.min(lo, v); hi = Math.max(hi, v); } }
      series.push({ name, points: pts });
      rows.push({ case: name, settle: { iterations: st.iterations, change: st.change }, highestOverDepth: round(best, 3), atDepth: round(bestH, 3), atX: bestX, maxLoss: round(Math.max(...D), 3), reflection: round((hi - lo) / (hi + lo), 3) });
      f.destroy();
    }
    plots.bench.push({ title: 'Breaking on 1:30: highest crest over depth', x: 'x (m), shore at 496', y: '2 sum|Z| / h', series: [...series, { name: '0.78', points: [[160, 0.78], [496, 0.78]], dash: true }] });
    out.breaking = { rows };
    pass.breaking = rows.every((r) => Math.abs(r.highestOverDepth - 0.78) <= 0.1);
  } catch (e) { fail('breaking', e); }

  // 6. Sponge: an absorbing block in a flat strip throws a shadow, the wave that cancels the incoming
  //    sea behind it. It runs into the field's sponge (56 m, as along the field's axes); what comes back
  //    is the sponge's reflection.
  try {
    const nx = 384, nz = 8, L = nx * dx, width = 56;
    const cells = stripCells(nx, nz, dx, () => H, (x) => 2.5 * Math.max(0, 1 - x / 150) ** 2 + 2.5 * Math.min(Math.max((x - (L - width)) / width, 0), 1) ** 2, (x) => 0.5 * (smoothstep(240, 300, x) - smoothstep(360, 420, x)));
    const comps = periods.map((T) => ({ omega: TAU / T, dir: [1, 0] as [number, number], amp: 1 }));
    const f = await makeField(device, { nx, nz, dx, x0: 0, z0: 0, wrapZ: true }, comps, { hFar: H, breaking: false }, cells);
    const st = await settle(f, 5000, 1e-4);
    const s = await f.readScattered();
    const rows = comps.map((cp, c) => {
      let sum = 0, k = 0;
      for (let i = 0; i < nx; i++) { const x = (i + 0.5) * dx; if (x > 450 && x < L - width - 10) { const t = f.total(s, c, i, 0); sum += Math.hypot(t[0], t[1]); k++; } }
      return { period: round(TAU / cp.omega, 3), wavelength: round(TAU / f.info[c].k, 3), reflection: round(sum / k, 3) };
    });
    f.destroy();
    out.sponge = { settle: { iterations: st.iterations, change: st.change }, width, rows };
    pass.sponge = rows.every((r) => r.reflection < 0.05);
  } catch (e) { fail('sponge', e); }

  out.pass = pass;
  return out;
}

// ---------------------------------------------------------------------------------------------------
// The cay's field: convergence and cost at 256 x 256 x 12 in f32 and packed f16, and a big swell.

async function timeIterations(device: GPUDevice, f: SeaField, timestamps: boolean, n = 40, repeats = 5): Promise<number> {
  const times: number[] = [];
  if (timestamps) {
    const set = device.createQuerySet({ type: 'timestamp', count: 2 });
    const resolve = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    for (let r = 0; r < repeats; r++) {
      const enc = device.createCommandEncoder();
      f.encode(enc, n, { querySet: set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 });
      enc.resolveQuerySet(set, 0, 2, resolve, 0);
      enc.copyBufferToBuffer(resolve, 0, read, 0, 16);
      device.queue.submit([enc.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const t = new BigInt64Array(read.getMappedRange());
      times.push(Number(t[1] - t[0]) / 1e6 / n);
      read.unmap();
    }
    set.destroy(); resolve.destroy(); read.destroy();
  } else {
    for (let r = 0; r < repeats; r++) {
      await device.queue.onSubmittedWorkDone();
      const t0 = performance.now();
      const enc = device.createCommandEncoder();
      f.encode(enc, n);
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
      times.push((performance.now() - t0) / n);
    }
  }
  times.sort((x, y) => x - y);
  return times[Math.floor(times.length / 2)];
}

export async function cayRun(device: GPUDevice, baked: Float32Array, timestamps: boolean, show: (key: string, picture: FieldPicture) => void) {
  const n = SEA_CELLS, dx = SEA_SIZE / n;
  const desc: SeaGridDesc = { nx: n, nz: n, dx, x0: -SEA_SIZE / 2, z0: -SEA_SIZE / 2 };
  const cells = seaCells(baked, n, SEA_SIZE);
  // h_far is the depth under the sponge; the components need the same value as the field.
  const hFar = seaFarDepth(cells)!;
  const out: Record<string, unknown> = {};
  const results: Record<string, { f: SeaField; z: Float32Array }> = {};
  const convergence: Series[] = [];
  const swell = new LongWaves(device);
  for (const [name, precision, height] of [['f32', 'f32', 0.42], ['f16', 'f16', 0.42], ['f32, swell 1 m', 'f32', 1.0]] as const) {
    try {
      swell.set({ height });
      const comps = seaComponents(swell, hFar);
      const f = await makeField(device, desc, comps, { precision }, cells);
      const ms = height === 0.42 ? await timeIterations(device, f, timestamps) : null;
      f.reset();
      const st = await settle(f, 6000, 1e-3, 50);
      if (height === 0.42) convergence.push({ name, points: st.history.map(([i, m]) => [i, Math.log10(Math.max(m, 1e-9))] as [number, number]) });
      const z = await f.readScattered();
      const D = await f.readBreaking();
      // The bar's band in front of the cay: highest crest over depth and breaking there.
      let barRatio = 0, barLoss = 0, shelfRatio = 0;
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const x = (i + 0.5) * dx - SEA_SIZE / 2, z2 = (j + 0.5) * dx - SEA_SIZE / 2;
        const h = cells[(j * n + i) * 4];
        if (h <= 0.3) continue;
        let sum = 0;
        for (let c = 0; c < comps.length; c++) { const t = f.total(z, c, i, j); sum += Math.hypot(t[0], t[1]); }
        const ratio = (2 * sum) / h;
        const r = Math.hypot(x - CAY_CENTRE[0], z2 - CAY_CENTRE[1]);
        if (r > 60 && r < 110 && z2 < 0) { barRatio = Math.max(barRatio, ratio); barLoss = Math.max(barLoss, D[j * n + i]); }
        if (Math.abs(x) < 30 && z2 > -40 && z2 < -30) shelfRatio = Math.max(shelfRatio, ratio);
      }
      out[name] = {
        msPerIteration: ms === null ? undefined : round(ms, 3), megabytes: round((f.zs.size * 3) / 2 ** 20, 3),
        iterationsToChange1e3: st.converged ? st.iterations : null, finalChange: st.change, finalRms: st.rms,
        history: st.history.filter((_, k) => k % 10 === 9).map(([i, m, r]) => [i, round(m, 2), round(r, 2)]),
        bar: { highestOverDepth: round(barRatio, 3), maxBreaking: round(barLoss, 3) },
        // At the seaward rim of the square, against the plane swell of today's formula on the shelf.
        shelfAtRim: { highestOverDepth: round(shelfRatio, 3), planeSwell: round((2 * swell.components.reduce((s, c) => s + c[4], 0)) / SHELF_DEPTH, 3) },
      };
      // The default swell's fields stay for the comparison and the picture.
      if (height === 0.42) results[name] = { f, z };
      else f.destroy();
    } catch (e) {
      out[name] = { error: String((e as Error)?.stack ?? e) };
    }
  }
  // f16 against f32 after both settled.
  const a = results.f32, b = results.f16;
  if (a && b) {
    let max = 0, sum = 0;
    const per = n * n;
    for (let q = 0; q < a.z.length; q += 2) {
      const amp = a.f.info[Math.floor(q / 2 / per)].amp;
      const d = Math.hypot(a.z[q] - b.z[q], a.z[q + 1] - b.z[q + 1]) / amp;
      max = Math.max(max, d);
      sum += d * d;
    }
    out.f16AgainstF32 = { max: round(max, 3), rms: round(Math.sqrt(sum / (a.z.length / 2)), 3) };
    b.f.destroy();
  }
  // Pictures and plots from the f32 field: the sea at t = 0 with the components' phases, and the
  // highest crest of a set.
  if (a) {
    const data = new Float32Array(n * n * 4);
    const comps = a.f.components as (SeaComponent & { phase: number })[];
    const section: [number, number][] = [];
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      let eta = 0, sum = 0;
      for (let c = 0; c < comps.length; c++) {
        const t = a.f.total(a.z, c, i, j);
        const p = comps[c].phase;
        eta += t[0] * Math.cos(p) - t[1] * Math.sin(p);
        sum += Math.hypot(t[0], t[1]);
      }
      const h = cells[(j * n + i) * 4];
      data.set([0, 0, h > 0 ? 2 * sum : -1, h > 0 ? eta : 0], (j * n + i) * 4);
      if (i === Math.round((CAY_CENTRE[0] + SEA_SIZE / 2) / dx - 0.5)) section.push([(j + 0.5) * dx - SEA_SIZE / 2, h > 0.3 ? 2 * sum : NaN]);
    }
    show('cay', { data, n, size: SEA_SIZE, scale: 0.6 });
    plots.cay = [
      { title: 'Cay field 256 x 256 x 12: largest change per iteration', x: 'iteration', y: 'log10 change', series: convergence, marks: [] },
      { title: 'Highest crest of a set across the cay (x = 1 m), default swell', x: 'z (m)', y: '2 sum|Z| (m)', series: [{ name: 'field', points: section }], marks: [-36, 36] },
    ];
    a.f.destroy();
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Sea states over the cay: the bar's two promises (ocean-scales 3.6) and the spread of the iterations
// that step 4 has to plan for.

/** A sea state of the cay's field. crest: the bar's crest depth, null for no bar, left out for the floor's own. */
export interface SeaState { name: string; crest?: number | null; tide?: number; height?: number; period?: number; foam?: boolean }

/**
 * `foam` is what the bar must do: no foam with the default swell, also at tide -0.5 m; foam at 1 m.
 * Foam starts where the highest crest of a set, 2 sum|Z|, passes gamma h (step 6's source). The others
 * show the threshold (0.8 m), other crests (1.5 m as first proposed, 1.8 and 2.0 m) and the spread of
 * the iterations.
 */
export const SEA_STATES: SeaState[] = [
  { name: 'default swell, tide -0.5 m', tide: -0.5, foam: false },
  { name: 'default swell, tide 0', foam: false },
  { name: 'default swell, tide -0.3 m, crest 1.5 m', tide: -0.3, crest: 1.5 },
  { name: 'default swell, tide -0.5 m, crest 1.8 m', tide: -0.5, crest: 1.8 },
  { name: 'default swell, tide -0.5 m, crest 2.0 m', tide: -0.5, crest: 2.0 },
  { name: '0.8 m, tide 0', height: 0.8 },
  { name: '1 m, tide 0', height: 1, foam: true },
  { name: '1 m, tide 0, crest 1.8 m', height: 1, crest: 1.8 },
  { name: '1 m, tide 0, crest 2.0 m', height: 1, crest: 2.0 },
  { name: '1 m, tide +0.5 m', height: 1, tide: 0.5 },
  { name: '1 m, tide -0.5 m', height: 1, tide: -0.5, foam: true },
  { name: 'default swell, no bar', crest: null },
  { name: 'period 10 s, tide 0', period: 10 },
  { name: 'period 4 s, tide 0', period: 4 },
];

export async function seaStates(device: GPUDevice, floor: SeaFloor, show: (key: string, picture: FieldPicture) => void, states = SEA_STATES, most = 12000) {
  const n = floor.cells, size = floor.size, dx = size / n;
  const desc: SeaGridDesc = { nx: n, nz: n, dx, x0: -size / 2, z0: -size / 2 };
  const keep: SeaBar = { ...floor.settings.bar };
  const bake = async (bar: Partial<SeaBar>) => { floor.set({ bar: { ...keep, ...bar } }); floor.bake(); return downloadFloats(device, floor.texture, 1); };
  const at = (q: number) => (q < 0 ? null : [round(((q % n) + 0.5) * dx - size / 2, 3), round((Math.floor(q / n) + 0.5) * dx - size / 2, 3)]);
  const swell = new LongWaves(device);
  const base = { ...swell.swell };
  const rows: Record<string, unknown>[] = [];
  try {
    // On the bar: where the default bar lifts the floor by more than 0.25 m (or the state's own bar).
    const plain = await bake({ on: false });
    const withBar = await bake({ on: true });
    for (const st of states) {
      const row: Record<string, unknown> = { name: st.name };
      rows.push(row);
      let f: SeaField | null = null;
      try {
        const crest = st.crest === undefined ? keep.crest : st.crest;
        const tide = st.tide ?? 0;
        const baked = crest === null ? plain : crest === keep.crest ? withBar : await bake({ on: true, crest });
        const barred = crest === null ? withBar : baked;
        const cells = seaCells(baked, n, size, tide);
        const hFar = seaFarDepth(cells)!;
        swell.set({ ...base, height: st.height ?? base.height, period: st.period ?? base.period });
        const comps = seaComponents(swell, hFar);
        f = await makeField(device, desc, comps, {}, cells);
        const settled = await settle(f, most, 1e-3, 100);
        const z = await f.readScattered();
        const D = await f.readBreaking();
        const data = new Float32Array(n * n * 4);
        const bar = { max: 0, q: -1, D: 0, cells: 0, above: 0 };
        const lee = { max: 0, q: -1, cells: 0, above: 0 };
        const front = { max: 0, q: -1 }, rim = { max: 0, q: -1 }, water = { D: 0, q: -1 };
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
          const q = j * n + i, h = cells[q * 4];
          if (h <= 0.3) { data[q * 4 + 2] = -1; continue; }
          let sum = 0;
          for (let c = 0; c < comps.length; c++) { const t = f.total(z, c, i, j); sum += Math.hypot(t[0], t[1]); }
          const r = (2 * sum) / h;
          data[q * 4 + 2] = r;
          const x = (i + 0.5) * dx - size / 2, zz = (j + 0.5) * dx - size / 2;
          if (barred[q] - plain[q] > 0.25) {
            bar.cells++;
            if (r >= SEA_BREAKING.gamma) bar.above++;
            if (r > bar.max) { bar.max = r; bar.q = q; }
            bar.D = Math.max(bar.D, D[q]);
          }
          // The seaward rim of the square (and 4 m beyond), and the whole rim zone: the outer 6 m.
          if (Math.abs(x) < 30 && zz > -40 && zz < -30 && r > front.max) { front.max = r; front.q = q; }
          const sq = Math.max(Math.abs(x), Math.abs(zz));
          if (sq >= 30 && sq <= 36 && h > 1 && r > rim.max) { rim.max = r; rim.q = q; }
          // The lee beyond the square, where the shelf focuses what passes the cay's ends.
          if (zz > 40 && zz < 150 && Math.abs(x) < 80) {
            lee.cells++;
            if (r >= SEA_BREAKING.gamma) lee.above++;
            if (r > lee.max) { lee.max = r; lee.q = q; }
          }
          if (Math.hypot(x, zz) < 200 && D[q] > water.D) { water.D = D[q]; water.q = q; }
        }
        show(`ratio:${st.name}`, { data, n, size, scale: 1 });
        Object.assign(row, {
          crest, tide, height: swell.swell.height, period: swell.swell.period, hFar: round(hFar, 5),
          iterations: settled.converged ? settled.iterations : null, most, change: settled.change, rms: settled.rms,
          bar: { highestOverDepth: round(bar.max, 3), at: at(bar.q), depth: bar.q < 0 ? null : round(cells[bar.q * 4], 3), maxBreaking: round(bar.D, 3), shareAbove: round(bar.above / Math.max(bar.cells, 1), 3), cells: bar.cells },
          front: { highestOverDepth: round(front.max, 3), at: at(front.q) },
          rim: { highestOverDepth: round(rim.max, 3), at: at(rim.q), depth: rim.q < 0 ? null : round(cells[rim.q * 4], 3) },
          lee: { highestOverDepth: round(lee.max, 3), at: at(lee.q), depth: lee.q < 0 ? null : round(cells[lee.q * 4], 3), cellsAbove: lee.above, cells: lee.cells },
          // Today's plane swell at the rim: the same crest everywhere over the shelf.
          planeSwell: round((2 * swell.components.reduce((s, c) => s + c[4], 0)) / (SHELF_DEPTH + tide), 3),
          maxBreaking: { value: round(water.D, 3), at: at(water.q) },
          ...(st.foam === undefined ? {} : { pass: bar.max >= SEA_BREAKING.gamma === st.foam }),
        });
      } catch (e) {
        row.error = String((e as Error)?.stack ?? e);
      } finally {
        f?.destroy();
      }
    }
  } finally {
    floor.set({ bar: keep });
    floor.bake();
  }
  return { rows };
}
