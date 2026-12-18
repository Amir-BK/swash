/**
 * lab/sea: the sea floor and the sea field solver (docs/notes/ocean-scales.md, docs/notes/sea-field.md). The sea floor around
 * the cay (src/ocean/seafloor.wgsl) from above and in sections, and the sea field solver
 * (src/ocean/sea.wgsl) on analytic floors and on the cay's floor.
 *
 *   /lab/sea/                      bakes the floor and checks it at once
 *   await lab.runBench()           solver checks 1-6 on analytic floors (seconds on a fast GPU)
 *   await lab.runCay()             the cay's field: convergence and cost, f32 and packed f16
 *   await lab.runStates()          sea states over the cay: the bar's promises, the spread of the iterations
 *   lab.view(name, { half, centre, state })   'floor', 'homma', 'cay' or 'ratio' (highest crest over
 *                                  depth of one sea state); half = half the width shown, m
 *   lab.results                    everything measured so far
 */
import { DOMAIN } from '../../src/app/contracts.ts';
import { downloadFloats } from '../../src/gpu/download.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { SEA_CELLS, SEA_FAR_DEPTH, SEA_SIZE, SeaFloor } from '../../src/ocean/SeaFloor.ts';
import { createLab } from '../harness.ts';
import { benchChecks, cayRun, floorChecks, pictures, plots, SEA_STATES, seaStates, type FieldPicture, type Plot } from './checks.ts';

const lab = await createLab();
const { device } = lab;
const results: Record<string, any> = {};
const log = (...a: unknown[]) => console.log('[log]', ...a);

// ---------------------------------------------------------------------------------------------------
// Page: the map on the left, a panel with checks and sections on the right.

const PANEL = 560;
const style = document.createElement('style');
style.textContent = `
.viz-root { color-scheme: dark; --surface-1: #191919; --text-primary: #efefef; --text-secondary: #9c9c9c; --grid: #2c2c2c;
  --series-1: #338ced; --series-2: #e76624; --series-3: #00a888; }
.viz-root { position: fixed; top: 0; right: 0; width: ${PANEL}px; height: 100vh; box-sizing: border-box; padding: 10px 14px;
  background: var(--surface-1); color: var(--text-primary); font: 12px/1.35 system-ui, sans-serif; overflow: hidden; }
.viz-root h1 { font-size: 14px; font-weight: 600; margin: 0 0 2px; }
.viz-root .sub { color: var(--text-secondary); margin-bottom: 6px; }
.viz-root .key { display: flex; align-items: center; gap: 8px; color: var(--text-secondary); margin-bottom: 6px; }
.viz-root .ramp { width: 150px; height: 10px; border-radius: 2px; }
.viz-root ul { list-style: none; margin: 0 0 6px; padding: 0; }
.viz-root li { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.viz-root li .tag { display: inline-block; width: 44px; color: var(--text-secondary); }
.viz-root canvas { display: block; margin-top: 4px; }
.readout:empty { display: none; }
.readout { position: fixed; left: 8px; bottom: 6px; color: #efefef; font: 12px system-ui, sans-serif; background: #191919cc; padding: 2px 6px; border-radius: 3px; }
`;
document.head.append(style);
const panel = document.createElement('div');
panel.className = 'viz-root';
document.body.append(panel);
const readout = document.createElement('div');
readout.className = 'readout';
document.body.append(readout);

const css = getComputedStyle(panel);
const ink = (name: string) => css.getPropertyValue(name).trim();
const SERIES = ['--series-1', '--series-2', '--series-3'];

function niceStep(span: number, count = 4): number {
  const raw = Math.max(span, 1e-9) / count;
  const p = 10 ** Math.floor(Math.log10(raw));
  const m = raw / p;
  return (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
}

/** A line chart on a canvas: thin lines, recessive grid, legend, crosshair readout on hover. */
function drawPlot(canvas: HTMLCanvasElement, plot: Plot, hover: number | null = null): void {
  const dpr = devicePixelRatio;
  const W = canvas.width / dpr, H = canvas.height / dpr;
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const m = { l: 46, r: 10, t: 30, b: 28 };
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const s of plot.series) for (const [x, y] of s.points) {
    if (!Number.isFinite(y)) continue;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  if (!Number.isFinite(x0)) return;
  const pad = (y1 - y0) * 0.06 || 0.5;
  y0 -= pad; y1 += pad;
  const X = (x: number) => m.l + ((x - x0) / (x1 - x0 || 1)) * (W - m.l - m.r);
  const Y = (y: number) => H - m.b - ((y - y0) / (y1 - y0)) * (H - m.t - m.b);
  ctx.font = '11px system-ui, sans-serif';
  ctx.lineWidth = 1;
  // Grid and ticks.
  const ys = niceStep(y1 - y0), xs = niceStep(x1 - x0, 6);
  ctx.strokeStyle = ink('--grid');
  ctx.fillStyle = ink('--text-secondary');
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let y = Math.ceil(y0 / ys) * ys; y <= y1; y += ys) {
    ctx.beginPath(); ctx.moveTo(m.l, Y(y)); ctx.lineTo(W - m.r, Y(y)); ctx.stroke();
    ctx.fillText(String(Number(y.toPrecision(4))), m.l - 4, Y(y));
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let x = Math.ceil(x0 / xs) * xs; x <= x1; x += xs) ctx.fillText(String(Number(x.toPrecision(4))), X(x), H - m.b + 4);
  ctx.textAlign = 'right';
  ctx.fillText(plot.x, W - m.r, H - 13);
  ctx.save();
  ctx.translate(10, m.t + (H - m.t - m.b) / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center';
  ctx.fillText(plot.y, 0, -6);
  ctx.restore();
  // Marks: vertical reference lines.
  ctx.setLineDash([3, 3]);
  ctx.strokeStyle = ink('--text-secondary');
  for (const x of plot.marks ?? []) if (x >= x0 && x <= x1) { ctx.beginPath(); ctx.moveTo(X(x), m.t); ctx.lineTo(X(x), H - m.b); ctx.stroke(); }
  ctx.setLineDash([]);
  // Series.
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  let slot = 0;
  const colours = plot.series.map((s) => (s.name === '0.78' ? ink('--text-secondary') : ink(SERIES[Math.min(slot++, 2)])));
  plot.series.forEach((s, k) => {
    ctx.strokeStyle = colours[k];
    ctx.setLineDash(s.dash ? [6, 4] : []);
    ctx.beginPath();
    let pen = false;
    for (const [x, y] of s.points) {
      if (!Number.isFinite(y)) { pen = false; continue; }
      if (pen) ctx.lineTo(X(x), Y(y)); else ctx.moveTo(X(x), Y(y));
      pen = true;
    }
    ctx.stroke();
  });
  ctx.setLineDash([]);
  // Title and legend in text ink, a coloured swatch per series.
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillStyle = ink('--text-primary');
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.fillText(plot.title, m.l - 40, 13);
  ctx.font = '11px system-ui, sans-serif';
  if (plot.series.length > 1) {
    let lx = m.l;
    plot.series.forEach((s, k) => {
      ctx.strokeStyle = colours[k];
      ctx.setLineDash(s.dash ? [4, 3] : []);
      ctx.beginPath(); ctx.moveTo(lx, 23); ctx.lineTo(lx + 14, 23); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = ink('--text-primary');
      ctx.fillText(s.name, lx + 18, 27);
      lx += 26 + ctx.measureText(s.name).width;
    });
  }
  // Crosshair and the values at the nearest points.
  if (hover !== null && hover >= x0 && hover <= x1) {
    ctx.strokeStyle = ink('--text-secondary');
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(X(hover), m.t); ctx.lineTo(X(hover), H - m.b); ctx.stroke();
    const lines = [`${plot.x.split(' (')[0]} ${Number(hover.toPrecision(4))}`];
    plot.series.forEach((s) => {
      let best: [number, number] | null = null;
      for (const p of s.points) if (Number.isFinite(p[1]) && (!best || Math.abs(p[0] - hover) < Math.abs(best[0] - hover))) best = p;
      if (best) lines.push(`${s.name}: ${Number(best[1].toPrecision(4))}`);
    });
    const bw = Math.max(...lines.map((t) => ctx.measureText(t).width)) + 12;
    const bx = Math.min(X(hover) + 8, W - m.r - bw);
    ctx.fillStyle = '#000000d0';
    ctx.fillRect(bx, m.t + 4, bw, lines.length * 14 + 6);
    ctx.fillStyle = ink('--text-primary');
    lines.forEach((t, k) => ctx.fillText(t, bx + 6, m.t + 18 + k * 14));
  }
}

function plotCanvas(plot: Plot, height: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  const w = PANEL - 28;
  c.width = w * devicePixelRatio;
  c.height = height * devicePixelRatio;
  c.style.cssText = `width:${w}px;height:${height}px`;
  drawPlot(c, plot);
  c.addEventListener('mousemove', (e) => {
    const xs = plot.series.flatMap((s) => s.points.map((p) => p[0]));
    const lo = Math.min(...xs), hi = Math.max(...xs);
    const t = (e.offsetX - 46) / (w - 56);
    drawPlot(c, plot, lo + t * (hi - lo));
  });
  c.addEventListener('mouseleave', () => drawPlot(c, plot));
  return c;
}

// ---------------------------------------------------------------------------------------------------
// The map: one picture (rgba32float over `size` metres) in one of three encodings.

const MAP = new UniformStruct(device, 'MapView', { rect: 'vec4f', world: 'vec4f', info: 'vec4f', extra: 'vec4f' });
const drawMap = lab.fullscreen('sea.map', /* wgsl */ `${MAP.wgsl}
@group(0) @binding(0) var<uniform> M: MapView;
@group(0) @binding(1) var pic: texture_2d<f32>;

fn pic_at(w: vec2f) -> vec4f {
  let n = i32(M.info.z);
  let u = (w + 0.5 * M.world.w) / M.world.w * M.info.z - 0.5;
  let i = vec2i(floor(u));
  let f = u - floor(u);
  let hi = vec2i(n - 1);
  let a = textureLoad(pic, clamp(i, vec2i(0), hi), 0);
  let b = textureLoad(pic, clamp(i + vec2i(1, 0), vec2i(0), hi), 0);
  let c = textureLoad(pic, clamp(i + vec2i(0, 1), vec2i(0), hi), 0);
  let d = textureLoad(pic, clamp(i + vec2i(1, 1), vec2i(0), hi), 0);
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

fn contour(v: f32, interval: f32) -> f32 {
  let f = v / interval;
  let w = max(fwidth(f), 1e-6);
  return 1.0 - smoothstep(0.5 * w, 1.5 * w, abs(fract(f + 0.5) - 0.5));
}

fn stroke(dpx: f32, width: f32) -> f32 { return 1.0 - smoothstep(0.5 * width - 0.5, 0.5 * width + 0.5, dpx); }

@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let local = (p.xy - M.rect.xy) / M.rect.z;
  let inside = all(local >= vec2f(0.0)) && all(local <= vec2f(1.0));
  let mpp = 2.0 * M.world.z / M.rect.z;
  let w = M.world.xy + (local * 2.0 - 1.0) * M.world.z;
  let v = pic_at(w);
  let metre = contour(v.x, 1.0);
  let halfMetre = contour(v.x, 0.5);
  let shore = 1.0 - smoothstep(0.75, 1.75, abs(v.x) / max(fwidth(v.x), 1e-6));
  let level = contour(v.z, M.info.w);
  var col: vec3f;
  if (M.info.x < 0.5) {
    // Floor: depth one hue light to dark, land in sand, 1 m and 0.5 m isobaths, the shoreline.
    let t = clamp(-v.x / ${SEA_FAR_DEPTH.toFixed(2)}, 0.0, 1.0);
    let water = mix(vec3f(0.80, 0.89, 0.95), vec3f(0.04, 0.16, 0.31), pow(t, 0.8));
    let land = mix(vec3f(0.85, 0.79, 0.64), vec3f(0.60, 0.52, 0.37), clamp(v.x / 2.5, 0.0, 1.0));
    col = select(water, land, v.x > 0.0);
    let lineInk = select(col * 0.45, min(col + vec3f(0.30), vec3f(1.0)), t > 0.5);
    col = mix(col, lineInk, max(metre * 0.85, halfMetre * 0.3));
    col = mix(col, vec3f(0.10), shore);
  } else if (M.info.x < 1.5) {
    // Amplitude: one hue, dark to light on the dark surface; walls and land grey.
    let t = clamp(v.z / M.info.y, 0.0, 1.0);
    col = mix(vec3f(0.05, 0.12, 0.22), vec3f(0.88, 0.94, 1.0), t);
    col = mix(col, col * 0.55 + vec3f(0.02), level * 0.8);
    col = select(col, vec3f(0.24), v.z < 0.0);
  } else {
    // Surface elevation: troughs blue, crests orange, grey at rest; land in dull sand.
    let s = clamp(v.w / M.info.y, -1.0, 1.0);
    let mid = vec3f(0.33);
    col = select(mix(mid, vec3f(0.906, 0.400, 0.141), s), mix(mid, vec3f(0.200, 0.549, 0.929), -s), s < 0.0);
    col = select(col, vec3f(0.45, 0.39, 0.28), v.z < 0.0);
  }
  // The simulated square and the radius from which the floor is flat.
  col = mix(col, vec3f(0.97, 0.80, 0.25), stroke(abs(max(abs(w.x), abs(w.y)) - M.extra.x) / mpp, 1.6) * M.extra.z);
  let dash = step(0.5, fract(atan2(w.y, w.x) * 40.0 / 6.2831853));
  col = mix(col, vec3f(0.97), stroke(abs(length(w) - M.extra.y) / mpp, 1.4) * dash * M.extra.z);
  return vec4f(select(vec3f(0.098), col, inside), 1.0);
}
`);

interface Shown { key: string; texture: GPUTexture; picture: FieldPicture }
let shown: Shown | null = null;
const textures = new Map<string, GPUTexture>();
function upload(key: string, picture: FieldPicture): GPUTexture {
  textures.get(key)?.destroy();
  const t = device.createTexture({ label: `sea.pic.${key}`, size: [picture.n, picture.n], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: t }, picture.data, { bytesPerRow: picture.n * 16 }, [picture.n, picture.n]);
  textures.set(key, t);
  return t;
}
const show = (key: string, picture: FieldPicture) => { pictures[key] = picture; upload(key, picture); };

const MODES: Record<string, { mode: number; interval: number; key: string; legend: string }> = {
  floor: { mode: 0, interval: 1, key: 'floor', legend: 'depth 0 to 11.2 m; isobaths 1 m (0.5 m faint); black: shoreline; yellow: the 72 m square; dashed: flat from 190 m' },
  homma: { mode: 1, interval: 0.25, key: 'homma', legend: "Homma's island: |eta| over the incident wave, 0 to 4.5, contours 0.25; grey: the wall at r = 30 m" },
  cay: { mode: 2, interval: 0.1, key: 'cay', legend: 'sea surface at t = 0, default swell (12 components), -0.6 to 0.6 m; troughs blue, crests orange' },
  ratio: { mode: 1, interval: 0.78, key: 'ratio', legend: 'highest crest of a set over depth, 2 sum|Z| / h, 0 to 1; contour at 0.78, foam above; grey: land or under 0.3 m' },
};

let current = { name: 'floor', half: SEA_SIZE / 2, centre: [0, 0] as [number, number], key: 'floor' };

function render(): void {
  const view = MODES[current.name];
  const picture = pictures[current.key];
  const texture = textures.get(current.key);
  if (!picture || !texture) return;
  shown = { key: current.key, texture, picture };
  const size = Math.min(lab.canvas.height, lab.canvas.width - PANEL * devicePixelRatio);
  MAP.set({
    rect: [0, 0, size, devicePixelRatio],
    world: [current.centre[0], current.centre[1], current.half, picture.size],
    info: [view.mode, picture.scale, picture.n, view.interval],
    extra: [DOMAIN / 2, 190, current.name === 'homma' ? 0 : 1, 0],
  }).flush();
  const enc = device.createCommandEncoder({ label: 'sea.map' });
  drawMap(enc, lab.context.getCurrentTexture().createView(), { M: MAP, pic: texture });
  device.queue.submit([enc.finish()]);
}

lab.canvas.addEventListener('mousemove', (e) => {
  const size = Math.min(innerHeight, innerWidth - PANEL);
  if (!shown || e.clientX > size) { readout.textContent = ''; return; }
  const x = current.centre[0] + ((e.clientX / size) * 2 - 1) * current.half;
  const z = current.centre[1] + ((e.clientY / size) * 2 - 1) * current.half;
  const { picture } = shown;
  const i = Math.floor(((x + picture.size / 2) / picture.size) * picture.n);
  const j = Math.floor(((z + picture.size / 2) / picture.size) * picture.n);
  if (i < 0 || j < 0 || i >= picture.n || j >= picture.n) { readout.textContent = ''; return; }
  const v = picture.data.subarray((j * picture.n + i) * 4, (j * picture.n + i) * 4 + 4);
  const what = current.name === 'floor' ? `height ${v[0].toFixed(3)} m` : current.name === 'homma' ? `|eta| ${v[2].toFixed(3)}` : current.name === 'ratio' ? `2 sum|Z| / h ${v[2].toFixed(3)}` : `eta ${v[3].toFixed(3)} m, highest crest ${v[2].toFixed(3)} m`;
  readout.textContent = `x ${x.toFixed(1)} m, z ${z.toFixed(1)} m: ${what}`;
});

// ---------------------------------------------------------------------------------------------------
// Check summaries for the panel.

const fmt = (v: unknown, d = 3) => (typeof v === 'number' ? String(Number(v.toPrecision(d))) : String(v));
const mark = (ok: boolean | undefined) => (ok === undefined ? '-' : ok ? '✓ pass' : '✗ FAIL');

function summary(name: string): [boolean | undefined, string][] {
  const out: [boolean | undefined, string][] = [];
  if (name === 'floor') {
    const f = results.floor;
    if (!f) return [[undefined, 'floor checks not run']];
    if (f.error) return [[false, f.error]];
    out.push([f.pass.inside, `inside the square: |sea_floor - island_height| <= ${fmt(f.insideMaxMm)} mm (baked ${fmt(f.bakedInsideMaxMm)} mm)`]);
    out.push([f.pass.flat, `flat at 11.2 m beyond 190 m: within ${fmt(f.flatMaxMm)} mm (baked ${fmt(f.flatBakedMaxMm)} mm)`]);
    out.push([f.pass.edge, `square's edge: jump ${fmt(f.edgeJumpMm)} mm; steepest slope across ${fmt(f.edgeSlopeMax)}`]);
    const r = f.bar.rays;
    out.push([f.pass.bar, `bar: crest ${fmt(Math.min(...r.map((x: any) => x.crestDepth)), 4)} to ${fmt(Math.max(...r.map((x: any) => x.crestDepth)), 4)} m deep, ${fmt(Math.min(...r.map((x: any) => x.crestDistance)), 4)} to ${fmt(Math.max(...r.map((x: any) => x.crestDistance)), 4)} m out (set ${f.bar.set.crest} m at ${f.bar.set.distance} m)`]);
    out.push([f.pass.gap, `gap: the floor without bar within ${fmt(f.bar.gapAgainstNoBarMm)} mm`]);
    out.push([f.pass.barOff, `bar off: no crest on any ray; elsewhere unchanged within ${fmt(f.bar.off.maxDiffAwayMm)} mm`]);
  } else if (name === 'homma') {
    const b = results.bench;
    if (!b) return [[undefined, 'solver checks not run: lab.runBench()']];
    const p = b.pass ?? {};
    const err = (k: string) => b[k]?.error ? `${k}: ${String(b[k].error).split('\n')[0]}` : null;
    out.push([p.flat, err('flat') ?? `1 flat floor: scattered ${fmt(b.flat.scatteredMax, 2)} of the incoming amplitude`]);
    out.push([p.slope, err('slope') ?? `2 slope head-on: amplitude off flux conservation <= ${fmt(Math.max(...b.slope.rows.map((r: any) => r.amplitudeErrorMax)) * 100, 2)} %, phase <= ${fmt(Math.max(...b.slope.rows.map((r: any) => r.phaseErrorMaxRad)), 2)} rad`]);
    out.push([p.oblique, err('oblique') ?? `3 slope at 30°: on the shelf ${fmt(b.oblique.shelfMeasuredDeg, 4)}°, Snell ${fmt(b.oblique.shelfSnellDeg, 4)}°`]);
    out.push([p.homma, err('homma') ?? `4 Homma's island: worst ${b.homma.rows.map((r: any) => `${fmt(r.worstOverPeak * 100, 2)} %`).join(', ')} of each section's peak`]);
    out.push([p.breaking, err('breaking') ?? `5 breaking on 1:30: highest crest / depth ${b.breaking.rows.map((r: any) => fmt(r.highestOverDepth)).join(', ')}`]);
    out.push([p.sponge, err('sponge') ?? `6 sponge: reflection ${b.sponge.rows.map((r: any) => `${fmt(r.reflection * 100, 2)} %`).join(', ')}`]);
  } else if (name === 'ratio') {
    const s = results.states;
    if (!s) return [[undefined, 'sea states not run: lab.runStates()']];
    if (s.error) return [[false, String(s.error).split('\n')[0]]];
    for (const r of s.rows) {
      if (r.error) { out.push([false, `${r.name}: ${String(r.error).split('\n')[0]}`]); continue; }
      out.push([r.pass, `${r.name}: bar ${fmt(r.bar.highestOverDepth)} (D ${fmt(r.bar.maxBreaking, 2)}) rim ${fmt(r.rim.highestOverDepth)} lee ${fmt(r.lee.highestOverDepth)}, ${r.iterations ?? `> ${r.most}`} it.`]);
    }
  } else {
    const c = results.cay;
    if (!c) return [[undefined, 'cay field not run: lab.runCay()']];
    for (const k of ['f32', 'f16', 'f32, swell 1 m']) {
      const r = c[k];
      if (!r) continue;
      if (r.error) { out.push([false, `${k}: ${String(r.error).split('\n')[0]}`]); continue; }
      out.push([r.iterationsToChange1e3 !== null, `${k}: ${r.msPerIteration !== undefined ? `${fmt(r.msPerIteration)} ms per iteration, ` : ''}change < 1e-3 after ${r.iterationsToChange1e3 ?? `more than ${r.history.at(-1)?.[0] ?? '?'} (left ${fmt(r.finalChange, 2)})`}; bar crest/h ${fmt(r.bar.highestOverDepth)}`]);
    }
    if (c.f16AgainstF32) out.push([undefined, `f16 against f32, settled: largest ${fmt(c.f16AgainstF32.max, 2)}, rms ${fmt(c.f16AgainstF32.rms, 2)} of the amplitude`]);
  }
  return out;
}

function panelFor(name: string): void {
  panel.textContent = '';
  const h = document.createElement('h1');
  h.textContent = name === 'floor' ? 'Sea floor around the cay' : name === 'homma' ? 'Sea field solver on analytic floors' : name === 'ratio' ? 'Sea states over the cay: where the bar foams (M12 step 3)' : 'Sea field over the cay, 256 x 256 x 12 (M12 step 3)';
  const sub = document.createElement('div');
  sub.className = 'sub';
  sub.textContent = `map: ${MODES[name].legend}${name === 'ratio' ? `. Shown: ${current.key.slice(6)}. Bar: largest on cells the bar lifts by 0.25 m; rim: the outer 6 m of the square` : ''}`;
  const list = document.createElement('ul');
  for (const [ok, text] of summary(name)) {
    const li = document.createElement('li');
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = mark(ok);
    li.append(tag, text);
    li.title = text;
    list.append(li);
  }
  panel.append(h, sub, list);
  const set = plots[name === 'homma' ? 'bench' : name] ?? [];
  const room = innerHeight - list.getBoundingClientRect().bottom - 16;
  const each = Math.max(120, Math.min(200, Math.floor(room / Math.max(set.length, 1)) - 6));
  for (const p of set) panel.append(plotCanvas(p, each));
}

function view(name: string, opts: { half?: number; centre?: [number, number]; state?: string } = {}): string {
  const key = name === 'ratio' ? `ratio:${opts.state ?? SEA_STATES[0].name}` : MODES[name].key;
  current = { name, half: opts.half ?? (name === 'homma' || name === 'cay' || name === 'ratio' ? 200 : SEA_SIZE / 2), centre: opts.centre ?? [0, 0], key };
  panelFor(name);
  render();
  return name;
}

// ---------------------------------------------------------------------------------------------------
// Start: bake the floor and check it.

const floor = new SeaFloor(device);
floor.bake();
let baked = await downloadFloats(device, floor.texture, 1);
const floorPicture = (heights: Float32Array): FieldPicture => {
  const data = new Float32Array(SEA_CELLS * SEA_CELLS * 4);
  for (let c = 0; c < heights.length; c++) data[c * 4] = heights[c];
  return { data, n: SEA_CELLS, size: SEA_SIZE, scale: 1 };
};
show('floor', floorPicture(baked));
try {
  results.floor = await floorChecks(floor, baked, async () => { floor.bake(); baked = await downloadFloats(device, floor.texture, 1); return baked; });
  log('floor', JSON.stringify(results.floor));
} catch (e) {
  results.floor = { error: String((e as Error)?.stack ?? e) };
  console.error(e);
}
view('floor');

async function runBench() {
  try {
    results.bench = await benchChecks(device, show);
  } catch (e) {
    results.bench = { error: String((e as Error)?.stack ?? e) };
  }
  return results.bench;
}

async function runCay() {
  try {
    results.cay = await cayRun(device, baked, lab.timestamps, show);
  } catch (e) {
    results.cay = { error: String((e as Error)?.stack ?? e) };
  }
  return results.cay;
}

async function runStates() {
  try {
    results.states = await seaStates(device, floor, show);
  } catch (e) {
    results.states = { error: String((e as Error)?.stack ?? e) };
  }
  return results.states;
}

results.adapter = { vendor: lab.info.vendor, architecture: lab.info.architecture, description: lab.info.description, timestamps: lab.timestamps };
lab.ready({ results, view, runBench, runCay, runStates, floor, plots });
