/** Numeric checks of the sky against the spectral reference in truth.json, and GPU timings. */
import type { Profiler } from '../../src/gpu/profiler.ts';
import { luminance, type Vec3Tuple } from '../../src/render/sky/constants.ts';
import { DEFAULT_SKY, NIGHT_GLOW, type Sky } from '../../src/render/sky/sky.ts';
import library from '../../src/shaders/sky.wgsl?raw';
import type { Lab } from '../harness.ts';
import { ThreeCheck, type ThreeView } from './three.ts';
import truth from './truth.json';

const RAD = Math.PI / 180;
/** See SKY_VIEW_GUTTER in sky.wgsl. */
const GUTTER = 0.015625;

const half = new Float32Array(65536);
for (let i = 0; i < 65536; i++) {
  const e = (i >> 10) & 31;
  const m = i & 1023;
  half[i] = (i & 32768 ? -1 : 1) * (e === 0 ? m * 2 ** -24 : e === 31 ? Infinity : (1 + m / 1024) * 2 ** (e - 15));
}

interface Image { width: number; height: number; at(x: number, y: number): Vec3Tuple; sample(u: number, v: number): Vec3Tuple }

async function read(device: GPUDevice, texture: GPUTexture, mip = 0): Promise<Image> {
  const width = texture.width >> mip;
  const height = texture.height >> mip;
  const stride = Math.ceil((width * 8) / 256) * 256;
  const buffer = device.createBuffer({ size: stride * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture, mipLevel: mip }, { buffer, bytesPerRow: stride }, [width, height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const raw = new Uint16Array(buffer.getMappedRange().slice(0));
  buffer.destroy();
  const at = (x: number, y: number): Vec3Tuple => {
    const i = (Math.min(Math.max(y, 0), height - 1) * stride) / 2 + Math.min(Math.max(x, 0), width - 1) * 4;
    return [half[raw[i]], half[raw[i + 1]], half[raw[i + 2]]];
  };
  const sample = (u: number, v: number): Vec3Tuple => {
    const x = u * width - 0.5;
    const y = v * height - 0.5;
    const i = Math.floor(x);
    const j = Math.floor(y);
    const fx = x - i;
    const fy = y - j;
    const [a, b, c, d] = [at(i, j), at(i + 1, j), at(i, j + 1), at(i + 1, j + 1)];
    return [0, 1, 2].map((q) => (a[q] * (1 - fx) + b[q] * fx) * (1 - fy) + (c[q] * (1 - fx) + d[q] * fx) * fy) as Vec3Tuple;
  };
  return { width, height, at, sample };
}

const viewUv = (azimuth: number, elevation: number, height: number): [number, number] => {
  const a = Math.atan2(Math.sin(azimuth), Math.cos(azimuth));
  return [0.5 + (a / (2 * Math.PI)) * (1 - 2 * GUTTER), (Math.sqrt(elevation / (Math.PI / 2)) * (height - 1) + 0.5) / height];
};

/** Texture coordinates of a direction in a square octahedral map of the given size, see sky_reflection_level. */
function octahedral(size: number, x: number, y: number, z: number): [number, number] {
  const side = Math.abs(x) + Math.abs(z);
  const up = Math.abs(y);
  const t = Math.sqrt(up / (side + up));
  let p = x / ((side + up) * (1 + t));
  let q = z / ((side + up) * (1 + t));
  if (y < 0) [p, q] = [(1 - Math.abs(q)) * (p >= 0 ? 1 : -1), (1 - Math.abs(p)) * (q >= 0 ? 1 : -1)];
  return [((p * 0.5 + 0.5) * (size - 1) + 0.5) / size, ((q * 0.5 + 0.5) * (size - 1) + 0.5) / size];
}

/** Illuminance of level ground from the sky map. */
function horizontal(view: Image): Vec3Tuple {
  const sum: Vec3Tuple = [0, 0, 0];
  const rows = 400;
  const columns = 720;
  for (let j = 0; j < rows; j++) {
    const u = (j + 0.5) / rows;
    const e = (u * u * Math.PI) / 2;
    const w = ((Math.PI * u) / rows) * Math.cos(e) * Math.sin(e) * ((2 * Math.PI) / columns);
    for (let i = 0; i < columns; i++) {
      const c = view.sample(...viewUv(((i + 0.5) / columns) * 2 * Math.PI, e, view.height));
      for (let q = 0; q < 3; q++) sum[q] += c[q] * w;
    }
  }
  return sum;
}

const floats = (v: number[]): string => v.map((x) => x.toFixed(8)).join(', ');

/** Full-screen sky of one fixed camera. */
const backgroundCode = (v: ThreeView): string => `${library}
@group(0) @binding(0) var view: texture_2d<f32>;
@group(0) @binding(1) var cirrus: texture_2d<f32>;
@group(0) @binding(2) var data: texture_2d<f32>;
@group(0) @binding(3) var smp: sampler;
@group(0) @binding(4) var cirrusSmp: sampler;
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let ndc = (p.xy / vec2f(${v.width}.0, ${v.height}.0) * 2.0 - 1.0) * vec2f(1.0, -1.0);
  let dir = normalize(vec3f(${floats(v.forward)}) + vec3f(${floats(v.right)}) * (ndc.x * ${v.tanHalf * v.aspect}) + vec3f(${floats(v.up)}) * (ndc.y * ${v.tanHalf}));
  let pixelAngle = ${(2 * v.tanHalf) / v.height};
  return vec4f(sky_background(view, cirrus, data, smp, cirrusSmp, dir, pixelAngle) + sky_sun(cirrus, data, cirrusSmp, dir, pixelAngle), 1.0);
}`;

function seaView(width: number, height: number): ThreeView {
  const yaw = 262 * RAD;
  const pitch = 14 * RAD;
  return {
    width, height, tanHalf: Math.tan(30.5 * RAD), aspect: width / height,
    forward: [Math.cos(pitch) * Math.cos(yaw), Math.sin(pitch), Math.cos(pitch) * Math.sin(yaw)], right: [-Math.sin(yaw), 0, Math.cos(yaw)],
    up: [-Math.sin(pitch) * Math.cos(yaw), Math.cos(pitch), -Math.sin(pitch) * Math.sin(yaw)],
  };
}

export function checks(sky: Sky, lab: Lab, profiler: Profiler, set: (s: Record<string, number>) => boolean) {
  const { device } = lab;
  const refresh = (): void => {
    const encoder = device.createCommandEncoder();
    for (let i = 0; i < 12 && sky.encode(encoder); i++);
    device.queue.submit([encoder.finish()]);
  };

  /** GPU map and CPU model against the spectral reference. */
  async function verify(): Promise<string> {
    const lines: string[] = ['haze AOD  sun    sky lux reference  GPU      CPU     | sun lux reference  CPU    | direction error GPU mean  max'];
    const saved = { ...sky.params };
    sky.update({ whiteBalance: truth.whiteBalance as Vec3Tuple, moonElevation: -0.5, clouds: 0 });
    for (const c of truth.cases) {
      sky.update({ haze: Math.cbrt(c.tau), sunElevation: c.sun * RAD, sunAzimuth: 0 });
      refresh();
      const view = await read(device, sky.view);
      let mean = 0;
      let worst = 0;
      let where = '';
      let n = 0;
      c.radiance.forEach((row: number[][], i: number) => row.forEach((rgb, j) => {
        const e = c.elevations[i];
        const a = c.azimuths[j];
        const glow = luminance(NIGHT_GLOW) * (1 + 1.6 * (1 - Math.sin(e * RAD)) ** 4);
        const got = luminance(view.sample(...viewUv(a * RAD, e * RAD, view.height))) - glow;
        const error = Math.abs(got / luminance(rgb) - 1);
        mean += error;
        n++;
        if (error > worst) { worst = error; where = `el ${e} az ${a}`; }
      }));
      const lux = (v: number): string => (v * 10000).toPrecision(5).padStart(8);
      const percent = (v: number, reference: number): string => `${((v / reference - 1) * 100).toFixed(1)}%`.padStart(7);
      const reference = luminance(c.skyIlluminance);
      // The spectral model in truth.json knows no night glow.
      const floor = luminance(NIGHT_GLOW) * Math.PI * 1.107;
      const gpu = luminance(horizontal(view)) - floor;
      const cpu = luminance(sky.ambient.horizontal) - floor;
      const sunReference = luminance(c.sunIlluminance);
      const sun = luminance(sky.sun.illuminance);
      lines.push(`${String(c.tau).padEnd(6)} ${String(c.sun).padStart(5)}  ${lux(reference)} ${lux(gpu)} ${percent(gpu, reference)} ${lux(cpu)} ${percent(cpu, reference)} | ${lux(sunReference)} ${lux(sun)} ${sunReference > 1e-6 ? percent(sun, sunReference) : ''} | ${((100 * mean) / n).toFixed(1)}% ${(100 * worst).toFixed(1)}% (${where})`);
    }
    sky.update(saved);
    return lines.join('\n');
  }

  /** Rough mips of the reflection map against brute force sampling of the sharp one. */
  async function verifyReflection(): Promise<string> {
    refresh();
    const sharp = await read(device, sky.reflection);
    const levels = sky.reflection.mipLevelCount;
    const directions: [string, number, number][] = [['zenith', 90, 0], ['30 up, towards sun', 30, 0], ['10 up, away', 10, 180], ['horizon, side', 0.5, 90], ['horizon, sun', 2, 8], ['20 down', -20, 60]];
    const lines: string[] = [];
    for (let mip = 1; mip < levels; mip++) {
      const roughness = (mip / (levels - 1)) ** 1.5;
      const a2 = roughness ** 4;
      const map = await read(device, sky.reflection, mip);
      const cells: string[] = [];
      for (const [name, elevation, offset] of directions) {
        const e = elevation * RAD;
        const a = sky.params.sunAzimuth + offset * RAD;
        const n = [Math.cos(e) * Math.cos(a), Math.sin(e), Math.cos(e) * Math.sin(a)];
        const helper = Math.abs(n[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
        let t = [helper[1] * n[2] - helper[2] * n[1], helper[2] * n[0] - helper[0] * n[2], helper[0] * n[1] - helper[1] * n[0]];
        const length = Math.hypot(...t);
        t = t.map((v) => v / length);
        const b = [n[1] * t[2] - n[2] * t[1], n[2] * t[0] - n[0] * t[2], n[0] * t[1] - n[1] * t[0]];
        const sum = [0, 0, 0];
        let total = 0;
        const count = 60000;
        for (let i = 0; i < count; i++) {
          const u = (i + 0.5) / count;
          const phi = 2 * Math.PI * ((i * 0.6180339887498949) % 1);
          const cos2 = (1 - u) / (1 + (a2 - 1) * u);
          const c = Math.sqrt(cos2);
          const s = Math.sqrt(1 - cos2);
          const h = [0, 1, 2].map((q) => t[q] * s * Math.cos(phi) + b[q] * s * Math.sin(phi) + n[q] * c);
          const l = [0, 1, 2].map((q) => 2 * c * h[q] - n[q]);
          const w = l[0] * n[0] + l[1] * n[1] + l[2] * n[2];
          if (w <= 0) continue;
          const value = sharp.sample(...octahedral(sharp.width, l[0], l[1], l[2]));
          for (let q = 0; q < 3; q++) sum[q] += value[q] * w;
          total += w;
        }
        const reference = luminance(sum) / total;
        const got = luminance(map.sample(...octahedral(map.width, n[0], n[1], n[2])));
        cells.push(`${name} ${((got / reference - 1) * 100).toFixed(1)}%`);
      }
      lines.push(`mip ${mip} roughness ${roughness.toFixed(3)}: ${cells.join(', ')}`);
    }
    return lines.join('\n');
  }

  /** GPU milliseconds per pass and CPU milliseconds per update. */
  async function timings(frames = 90): Promise<Record<string, unknown>> {
    const saved = { ...sky.params };
    const run = async (change: (i: number) => Record<string, number>): Promise<{ gpu: Record<string, number>; total: number; cpu: number }> => {
      profiler.ms.clear();
      const sums = new Map<string, number>();
      let cpu = 0;
      let measured = 0;
      for (let i = 0; i < frames; i++) {
        const start = performance.now();
        set(change(i));
        cpu += performance.now() - start;
        const encoder = device.createCommandEncoder();
        sky.encode(encoder, profiler);
        const done = profiler.endFrame(encoder);
        device.queue.submit([encoder.finish()]);
        done?.();
        await device.queue.onSubmittedWorkDone();
        await new Promise((resolve) => setTimeout(resolve, 0));
        // The profiler smooths; clearing it per frame yields raw numbers.
        for (const [k, v] of profiler.ms) sums.set(k, (sums.get(k) ?? 0) + v);
        profiler.ms.clear();
        measured++;
      }
      const gpu = Object.fromEntries([...sums].map(([k, v]) => [k, +(v / measured).toFixed(4)]));
      return { gpu, total: +Object.values(gpu).reduce((a, b) => a + b, 0).toFixed(4), cpu: +(cpu / frames).toFixed(3) };
    };
    const result = {
      still: await run(() => ({})),
      timelapse: await run((i) => ({ sun: 12 - i * 0.05 })),
      jump: await run((i) => ({ sun: i % 2 ? 40 : 5 })),
      haze: await run((i) => ({ haze: 0.2 + i * 0.003 })),
      clouds: await run((i) => ({ haze: 0.2, sun: 12, clouds: 0.5, time: i / 60 })),
      night: await run((i) => ({ clouds: 0, sun: -12 - i * 0.02, moon: 30 + i * 0.02 })),
    };
    sky.update(saved);
    return result;
  }

  /** Illuminance table for the published clear sky comparison, in klx. */
  function energy(hazes = [0.2, 0.464]): string {
    const saved = { ...sky.params };
    sky.update({ ...DEFAULT_SKY, whiteBalance: [1, 1, 1] });
    const lines: string[] = [];
    for (const haze of hazes) for (const sun of [90, 60, 30, 15, 10.3, 5, 0, -3, -6]) {
      sky.update({ haze, sunElevation: sun * RAD });
      const direct = luminance(sky.sun.illuminance) * 10;
      const diffuse = luminance(sky.ambient.horizontal) * 10;
      lines.push(`haze ${haze} sun ${String(sun).padStart(5)}: direct ${direct.toFixed(2).padStart(7)}  sky ${diffuse.toFixed(diffuse < 0.1 ? 5 : 2).padStart(8)}  level ground ${(direct * Math.max(Math.sin(sun * RAD), 0) + diffuse).toFixed(diffuse < 0.1 ? 5 : 2).padStart(8)} klx`);
    }
    sky.update(saved);
    return lines.join('\n');
  }

  /** Irradiance from nine coefficients against integration of the sharp reflection map. */
  async function verifyAmbient(): Promise<string> {
    const saved = { ...sky.params };
    const lines: string[] = [];
    const normals: [string, number, number][] = [['up', 90, 0], ['45 to the sun', 45, 0], ['45 away', 45, 180], ['wall to the sun', 0, 0], ['wall aside', 0, 90], ['wall away', 0, 180], ['down', -90, 0]];
    for (const [haze, sun] of [[0.2, 10.3], [0.2, 60], [0.46, 30], [0.2, -3]]) {
      sky.update({ ...DEFAULT_SKY, haze, sunElevation: sun * RAD });
      refresh();
      const map = await read(device, sky.reflection);
      const level = luminance(sky.irradiance(0, 1, 0));
      const cells = normals.map(([name, elevation, offset]) => {
        const e = elevation * RAD;
        const a = sky.params.sunAzimuth + offset * RAD;
        const n = [Math.cos(e) * Math.cos(a), Math.sin(e), Math.cos(e) * Math.sin(a)];
        let sum = 0;
        const count = 120000;
        for (let i = 0; i < count; i++) {
          // Even points on the sphere, then a warp towards the horizon.
          const u = ((i + 0.5) / count) * 2 - 1;
          const y = u * Math.abs(u);
          const w = 2 * Math.abs(u) * ((4 * Math.PI) / count);
          const r = Math.sqrt(1 - y * y);
          const p = 2 * Math.PI * ((i * 0.6180339887498949) % 1);
          const d = [r * Math.cos(p), y, r * Math.sin(p)];
          const c = d[0] * n[0] + d[1] * n[1] + d[2] * n[2];
          // The stand-in sea of the map is for mirrors; the ambient light uses plain ground there.
          if (c > 0) sum += c * w * (y < 0 ? luminance(ground()) : luminance(map.sample(...octahedral(map.width, d[0], d[1], d[2]))));
        }
        return `${name} ${(((luminance(sky.irradiance(n[0], n[1], n[2])) - sum) / level) * 100).toFixed(1)}%`;
      });
      lines.push(`haze ${haze} sun ${sun}: ${cells.join(', ')}   (difference as share of the light on level ground)`);
    }
    sky.update(saved);
    return lines.join('\n');
  }

  const ground = (): Vec3Tuple => {
    const { sun, moon, ambient, params } = sky;
    return [0, 1, 2].map((q) => (params.groundAlbedo[q] / Math.PI) * (ambient.horizontal[q] + sun.illuminance[q] * Math.max(sun.direction[1], 0) + moon.illuminance[q] * Math.max(moon.direction[1], 0))) as Vec3Tuple;
  };

  /** Walks the light through a whole night and reports the largest step of any value the scene uses. */
  function verifyNightfall(): string {
    const saved = { ...sky.params };
    const lines: string[] = [];
    sky.update({ ...DEFAULT_SKY, sunElevation: 12 * RAD, moonElevation: 25 * RAD, moonAzimuth: 300 * RAD });
    let last = { level: sky.brightness, key: luminance(sky.key.illuminance), moon: false, up: luminance(sky.irradiance(0, 1, 0)) };
    let step = 0;
    let at = 0;
    for (let e = 12; e > -20; e -= 0.02) {
      sky.update({ sunElevation: e * RAD });
      const now = { level: sky.brightness, key: luminance(sky.key.illuminance), moon: sky.key.direction === sky.moon.direction, up: luminance(sky.irradiance(0, 1, 0)) };
      const change = Math.abs(now.level / last.level - 1);
      if (change > step) { step = change; at = e; }
      if (now.moon !== last.moon) lines.push(`shadows change from sun to moon at ${e.toFixed(2)} deg: sun ${(last.key * 10000).toFixed(2)} lux, moon ${(now.key * 10000).toFixed(2)} lux, sky ${(now.up * 10000).toFixed(0)} lux`);
      last = now;
    }
    lines.push(`largest step of the light on level ground: ${(100 * step).toFixed(2)}% per 0.02 deg at ${at.toFixed(2)} deg; darkest: ${(last.level * 10000).toFixed(2)} lux with moon`);
    sky.update({ moonElevation: -30 * RAD });
    lines.push(`without moon: ${(sky.brightness * 10000).toFixed(2)} lux`);
    sky.update(saved);
    return lines.join('\n');
  }

  /** GPU cost of drawing the sky over a whole frame, in milliseconds. */
  async function fillCost(): Promise<Record<string, number>> {
    const saved = { ...sky.params };
    const out: Record<string, number> = {};
    for (const [width, height] of [[1920, 1080], [3840, 2160]]) {
      const module = device.createShaderModule({ code: `@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0); }\n${backgroundCode(seaView(width, height))}` });
      const pipeline = device.createRenderPipeline({ layout: 'auto', vertex: { module }, fragment: { module, targets: [{ format: 'rgba16float' }] } });
      const target = device.createTexture({ size: [width, height], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT });
      const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [sky.view, sky.cirrus, sky.parameters].map((t, binding) => ({ binding, resource: t.createView() } as GPUBindGroupEntry)).concat([{ binding: 3, resource: sky.sampler }, { binding: 4, resource: sky.cirrusSampler }]) });
      for (const [name, change] of [['clear day', {}], ['cirrus', { clouds: 0.5 }], ['starry night', { sun: -15 }]] as const) {
        sky.update(DEFAULT_SKY);
        set(change);
        refresh();
        profiler.ms.clear();
        let sum = 0;
        const frames = 40;
        for (let i = 0; i < frames; i++) {
          const encoder = device.createCommandEncoder();
          const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store' }], ...profiler.pass('fill') } as GPURenderPassDescriptor);
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, group);
          pass.draw(3);
          pass.end();
          const done = profiler.endFrame(encoder);
          device.queue.submit([encoder.finish()]);
          done?.();
          await device.queue.onSubmittedWorkDone();
          await new Promise((resolve) => setTimeout(resolve, 0));
          sum += profiler.ms.get('fill') ?? 0;
          profiler.ms.clear();
        }
        out[`${width}x${height} ${name}`] = +(sum / frames).toFixed(3);
      }
      target.destroy();
    }
    sky.update(saved);
    return out;
  }

  /** The library inside three.js against the same library in a raw pipeline, and against stock three.js lights. */
  async function verifyThree(): Promise<string> {
    const three = await ThreeCheck.create(device, sky);
    const lines: string[] = [];
    const saved = { ...sky.params };
    const width = 960;
    const height = 540;
    const target = device.createTexture({ size: [width, height], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const view = seaView(width, height);
    const raw = lab.fullscreen('lab.raw', backgroundCode(view), 'rgba16float');
    for (const [name, change] of [['hero', {}], ['cirrus', { clouds: 0.5, time: 100 }], ['moon and stars', { sun: -15, moon: 24, moonAzimuth: 280, clouds: 0.2 }]] as const) {
      sky.update(DEFAULT_SKY);
      set(change);
      refresh();
      const encoder = device.createCommandEncoder();
      raw(encoder, target.createView(), { view: sky.view, cirrus: sky.cirrus, data: sky.parameters, smp: sky.sampler, cirrusSmp: sky.cirrusSampler });
      device.queue.submit([encoder.finish()]);
      const a = await read(device, target);
      const b = await three.background(view);
      const stride = b.length / height;
      let worst = 0;
      let sum = 0;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const l = luminance(a.at(x, y));
        const i = y * stride + x * 4;
        const d = Math.abs(luminance([half[b[i]], half[b[i + 1]], half[b[i + 2]]]) - l) / Math.max(l, 1e-6);
        worst = Math.max(worst, d);
        sum += d;
      }
      lines.push(`background ${name}: mean difference ${((100 * sum) / (width * height)).toFixed(4)}%, max ${(100 * worst).toFixed(3)}%`);
    }
    sky.update(DEFAULT_SKY);
    refresh();
    const size = 256;
    const spheres = await three.spheres(size);
    let worst = 0;
    const stride = spheres.nodes.length / size;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const i = y * stride + x * 4;
      const at = (p: Uint16Array): number => luminance([half[p[i]], half[p[i + 1]], half[p[i + 2]]]);
      if (Math.hypot(x - size / 2, y - size / 2) > 0.85 * 0.9 * (size / 2)) continue;
      worst = Math.max(worst, Math.abs(at(spheres.nodes) / at(spheres.standard) - 1));
    }
    const centre = (size / 2) * stride + (size / 2) * 4;
    const rgb = (p: Uint16Array): string => [0, 1, 2].map((q) => half[p[centre + q]].toFixed(4)).join(' ');
    lines.push(`white sphere, sky nodes against LightProbe + DirectionalLight: max ${(100 * worst).toFixed(2)}%; centre ${rgb(spheres.nodes)} / ${rgb(spheres.standard)}; metal centre ${rgb(spheres.metal)}`);
    sky.update(saved);
    return lines.join('\n');
  }

  return { verify, verifyReflection, verifyAmbient, verifyNightfall, verifyThree, timings, fillCost, energy, read: (t: GPUTexture, mip = 0) => read(device, t, mip) };
}
