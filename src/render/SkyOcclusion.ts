/**
 * How much of the open sky each spot of the beach sees, from the height of the
 * sand and everything solid on it: dark contacts under stones, dim holes.
 * One quarter of the map is refreshed per frame, objects move slowly enough.
 */
import { DOMAIN } from '../app/contracts.ts';
import { Kernel, type KernelGroup } from '../gpu/kernel.ts';
import type { Profiler } from '../gpu/profiler.ts';
import { UniformStruct } from '../gpu/struct.ts';
import { makeTexture } from '../gpu/textures.ts';

const PARTS = 4;

const CODE = /* wgsl */ `
@group(0) @binding(0) var<uniform> P: OcclusionParams;
@group(0) @binding(1) var sand: texture_2d<f32>;
@group(0) @binding(2) var solids: texture_2d<f32>;
@group(0) @binding(3) var smp: sampler;
@group(0) @binding(4) var occlusionOut: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let n = f32(textureDimensions(occlusionOut).x);
  let id = vec2u(gid.x, gid.y * ${PARTS}u + P.part);
  let uv = (vec2f(id) + 0.5) / n;
  let size = vec2f(textureDimensions(solids));
  let here = textureSampleLevel(sand, smp, uv, 0.0).x;
  let own = textureLoad(solids, vec2i(uv * size), 0).xw;
  var open = 0.0;
  for (var k = 0; k < 8; k++) {
    let a = (f32(k) + 0.5) * 0.78539816;
    let dir = vec2f(cos(a), sin(a));
    var wall = 0.0;   // sine squared of the horizon made by the ground and what stands on it
    var roof = 0.0;   // share hidden by things in the air
    var d = 0.045;
    for (var i = 0; i < 6; i++) {
      let q = uv + dir * d / ${DOMAIN}.0;
      let ground = textureSampleLevel(sand, smp, q, 0.0).x;
      let s = textureLoad(solids, vec2i(q * size), 0).xw;
      let stands = s.x > ground && s.y < ground + 0.03;
      let t = max(select(ground, max(ground, s.x), stands) - here, 0.0) / d;
      wall = max(wall, t * t / (1.0 + t * t));
      if (s.x > ground && !stands) {
        let hi = max(s.x - here, 0.0) / d;
        let lo = max(s.y - here, 0.0) / d;
        roof = max(roof, hi * hi / (1.0 + hi * hi) - lo * lo / (1.0 + lo * lo));
      }
      d *= 1.9;
    }
    open += max(1.0 - wall - roof, 0.0) / 8.0;
  }
  if (own.x > here + 0.01) { open *= clamp((own.y - here) / 0.5, 0.12, 1.0); }
  textureStore(occlusionOut, id, vec4f(open, 0.0, 0.0, 0.0));
}`;

export class SkyOcclusion {
  /** r32float, 1 = open sky. */
  readonly texture: GPUTexture;
  private readonly kernel: Kernel;
  private readonly params: UniformStruct<any>[];
  private readonly sampler: GPUSampler;
  private readonly groups = new Map<GPUTexture, KernelGroup[]>();
  private part = -1;

  constructor(device: GPUDevice, readonly size: number, private readonly solids: GPUTexture) {
    this.texture = makeTexture(device, { label: 'sky.occlusion', width: size, format: 'r32float' });
    this.params = Array.from({ length: PARTS }, (_, part) => new UniformStruct(device, 'OcclusionParams', { part: 'u32' }).set({ part }).flush());
    this.kernel = new Kernel(device, { label: 'sky.occlusion', code: this.params[0].wgsl + CODE, entry: 'main' });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
  }

  encode(encoder: GPUCommandEncoder, sandHeight: GPUTexture, profiler?: Profiler): void {
    let groups = this.groups.get(sandHeight);
    if (!groups) {
      groups = this.params.map((P) => this.kernel.group({ P, sand: sandHeight, solids: this.solids, smp: this.sampler, occlusionOut: this.texture }));
      this.groups.set(sandHeight, groups);
    }
    const pass = encoder.beginComputePass({ label: 'occlusion', ...profiler?.pass('occlusion') });
    // The very first call fills the whole map.
    const parts = this.part < 0 ? [0, 1, 2, 3] : [this.part];
    for (const p of parts) this.kernel.dispatch(pass, groups[p], this.size, this.size / PARTS);
    this.part = (this.part + 1) % PARTS;
    pass.end();
  }
}
