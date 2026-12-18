/**
 * Raw compute side of the sample: writes GPUTextures that three.js materials read without a copy,
 * and reads one texture (`edges`) that three.js has rendered.
 */
import { Kernel, type KernelGroup } from '../../src/gpu/kernel.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { makeTexture, PingPong } from '../../src/gpu/textures.ts';
import type { Profiler } from '../../src/gpu/profiler.ts';
import library from './sim.wgsl?raw';

export const DOMAIN = 72;
const GRID = 1024;
const TILE = 512;
const MIPS = 8;

export class Sim {
  /** r32float: sand surface in metres, uv = xz / DOMAIN + 0.5. */
  readonly sand: GPUTexture;
  /** rgba16float, two tiling layers with mips: height, slope x, slope z, unused. `.read` is the latest frame. */
  readonly waves: PingPong;
  /** rgba32float: ripple height now and one step ago, immersed thickness of bodies. */
  readonly ripples: PingPong;
  private readonly params;
  private readonly wave: Kernel;
  private readonly mip: Kernel;
  private readonly ripple: Kernel;
  private readonly groups = new Map<string, KernelGroup[]>();

  constructor(private readonly device: GPUDevice) {
    this.sand = makeTexture(device, { label: 'sand', width: GRID, format: 'r32float' });
    this.waves = new PingPong(device, { label: 'waves', width: TILE, format: 'rgba16float', layers: 2, mips: MIPS });
    this.ripples = new PingPong(device, { label: 'ripples', width: GRID, format: 'rgba32float' });
    this.params = new UniformStruct(device, 'SimParams', { time: 'f32', dt: 'f32' });
    const head = `${this.params.wgsl}${library}`;

    this.wave = new Kernel(device, { label: 'waves', code: /* wgsl */`${head}
@group(0) @binding(0) var<uniform> P: SimParams;
@group(0) @binding(1) var dst: texture_storage_2d_array<rgba16float, write>;
@compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = sim_TILES[id.z];
  let p = (vec2f(id.xy) + 0.5) / ${TILE}.0 * 6.2831853;
  var sum = vec3f(0.0);
  for (var i = 0; i < 20; i++) {
    let seed = f32(i) + f32(id.z) * 40.0;
    let a = (sim_hash(seed) - 0.5) * 2.2 + 1.57; // mostly towards the beach (+z)
    let k = round(vec2f(cos(a), sin(a)) * mix(2.0, select(9.0, 26.0, id.z == 1u), sim_hash(seed + 0.5)));
    let wave = length(k) * 6.2831853 / size;
    let amplitude = select(0.0125, 0.0011, id.z == 1u) / pow(length(k) / 4.0, 1.4);
    let phase = dot(k, p) - sqrt(9.81 * wave) * P.time + seed * 2.4;
    sum += vec3f(sin(phase), cos(phase) * k * 6.2831853 / size) * amplitude;
  }
  textureStore(dst, id.xy, id.z, vec4f(sum, 0.0));
}` });

    this.mip = new Kernel(device, { label: 'waves.mips', code: /* wgsl */`
@group(0) @binding(0) var src: texture_2d_array<f32>;
@group(0) @binding(1) var dst: texture_storage_2d_array<rgba16float, write>;
@compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy) * 2;
  textureStore(dst, id.xy, id.z, 0.25 * (textureLoad(src, p, id.z, 0) + textureLoad(src, p + vec2i(1, 0), id.z, 0) + textureLoad(src, p + vec2i(0, 1), id.z, 0) + textureLoad(src, p + vec2i(1, 1), id.z, 0)));
}` });

    this.ripple = new Kernel(device, { label: 'ripples', code: /* wgsl */`${head}
@group(0) @binding(0) var<uniform> P: SimParams;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var dst: texture_storage_2d<rgba32float, write>;
@group(0) @binding(3) var sand: texture_2d<f32>;
@group(0) @binding(4) var edges: texture_2d<f32>;
fn at(p: vec2i) -> f32 { return textureLoad(src, clamp(p, vec2i(0), vec2i(${GRID - 1})), 0).x; }
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy);
  let c = textureLoad(src, p, 0);
  let bed = textureLoad(sand, p, 0).x;
  let depth = max(-bed, 0.0);
  let cell = sim_DOMAIN / ${GRID}.0;
  let k = min(9.81 * depth * P.dt * P.dt / (cell * cell), 0.45);
  var next = c.x + (c.x - c.y) * 0.992 + k * (at(p + vec2i(1, 0)) + at(p - vec2i(1, 0)) + at(p + vec2i(0, 1)) + at(p - vec2i(0, 1)) - 4.0 * c.x);
  // The bodies push water up where they dive in and leave a hole where they rise.
  let e = textureLoad(edges, p, 0).xy;
  let immersed = max(min(e.x, 0.0) - max(-e.y, bed), 0.0);
  next += (immersed - c.z) * 0.30;
  textureStore(dst, p, vec4f(select(0.0, clamp(next, -0.5, 0.5), depth > 0.01), c.x, immersed, 0.0));
}` });
    this.bakeSand(head);
  }

  private bakeSand(head: string): void {
    const bake = new Kernel(this.device, { label: 'sand', code: /* wgsl */`${head}
@group(0) @binding(0) var dst: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let w = ((vec2f(id.xy) + 0.5) / ${GRID}.0 - 0.5) * sim_DOMAIN;
  let slope = 0.085 * w.y - 0.0022 * min(w.y, 0.0) * min(w.y, 0.0);
  let dunes = 0.55 * (sim_noise(w * 0.11 + 3.0) - 0.5) + 0.10 * (sim_noise(w * 0.45) - 0.5) + 0.035 * (sim_noise(w * 1.7) - 0.5);
  textureStore(dst, id.xy, vec4f(slope + dunes, 0.0, 0.0, 0.0));
}` });
    const enc = this.device.createCommandEncoder({ label: 'sand' });
    const pass = enc.beginComputePass();
    bake.dispatch(pass, bake.group({ dst: this.sand }), GRID, GRID);
    pass.end();
    this.device.queue.submit([enc.finish()]);
  }

  /** Bind groups are built once per ping-pong side. */
  private cached(key: string, make: () => KernelGroup[]): KernelGroup[] {
    let g = this.groups.get(key);
    if (!g) this.groups.set(key, (g = make()));
    return g;
  }

  /** `edges`: rg32float from three.js, top and negative bottom of every body, -1000 where there is none. */
  step(time: number, dt: number, edges: GPUTexture, profiler?: Profiler): void {
    this.params.set({ time, dt }).flush();
    const { device, waves, ripples } = this;
    const enc = device.createCommandEncoder({ label: 'sim' });
    const pass = enc.beginComputePass(profiler?.pass('sim') ?? { label: 'sim' });
    const level = (t: GPUTexture, m: number): GPUTextureView => t.createView({ dimension: '2d-array', baseMipLevel: m, mipLevelCount: 1 });

    const side = waves.write.label;
    this.wave.dispatch(pass, this.cached(`wave ${side}`, () => [this.wave.group({ P: this.params, dst: level(waves.write, 0) })])[0], TILE, TILE, 2);
    const mips = this.cached(`mips ${side}`, () => Array.from({ length: MIPS - 1 }, (_, m) => this.mip.group({ src: level(waves.write, m), dst: level(waves.write, m + 1) })));
    mips.forEach((g, m) => this.mip.dispatch(pass, g, TILE >> (m + 1), TILE >> (m + 1), 2));
    waves.swap();

    const group = this.cached(`ripple ${ripples.read.label} ${edges.label}`, () => [this.ripple.group({ P: this.params, src: ripples.read, dst: ripples.write, sand: this.sand, edges })])[0];
    this.ripple.dispatch(pass, group, GRID, GRID);
    ripples.swap();
    pass.end();
    const done = profiler?.endFrame(enc);
    device.queue.submit([enc.finish()]);
    done?.();
  }
}
