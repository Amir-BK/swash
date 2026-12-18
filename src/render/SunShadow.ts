/**
 * Sun shadows: a depth array with a close and a wide cascade, drawn raw from
 * the body pool plus the sand surface as it is drawn: the main grid plus the fine
 * relief around the visitor. Receivers filter with a blocker search,
 * so shadows are sharp at the contact and soften with distance like the real
 * half degree wide sun does.
 */
import { Matrix4, OrthographicCamera, Vector3, WebGPUCoordinateSystem } from 'three/webgpu';
import { DOMAIN } from '../app/contracts.ts';
import { compileModule } from '../gpu/kernel.ts';
import type { Profiler } from '../gpu/profiler.ts';
import { UniformStruct } from '../gpu/struct.ts';
import { BodyPool } from './BodyPool.ts';

/** The fine sand relief (Sand.detail): metres to add to the main grid, repeating every window.z metres. */
export interface ShadowRelief { texture: GPUTexture; window: Float32Array }

export const CASCADES = 2;
/** Depth range of the light volume in metres. */
const RANGE = 90;

export class SunShadow {
  readonly texture: GPUTexture;
  /** World to shadow uv and depth, per cascade. */
  readonly matrices = [new Matrix4(), new Matrix4()];
  /** Half width of each cascade in metres. */
  readonly extents: [number, number];
  private readonly views: GPUTextureView[];
  private readonly params: UniformStruct<any>[];
  private readonly bodies: GPURenderPipeline;
  private readonly sand: GPURenderPipeline;
  private readonly sandIndices: GPUBuffer;
  private readonly bodyGroups: GPUBindGroup[];
  private sandGroups: GPUBindGroup[] = [];
  private sandTexture: GPUTexture | null = null;
  private reliefTexture: GPUTexture | null = null;
  private readonly sampler: GPUSampler;
  private readonly repeat: GPUSampler;
  private readonly camera = new OrthographicCamera();
  private readonly grid = 384;
  private readonly _look = new Vector3();
  private readonly _target = new Vector3();
  private readonly _right = new Vector3();
  private readonly _up = new Vector3();
  private readonly _vp = new Matrix4();

  constructor(private readonly device: GPUDevice, readonly size: number, private readonly pool: BodyPool, extents: [number, number] = [9, 46]) {
    this.extents = extents;
    this.texture = device.createTexture({ label: 'sun.shadow', size: [size, size, CASCADES], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    this.views = extents.map((_, i) => this.texture.createView({ dimension: '2d', baseArrayLayer: i, arrayLayerCount: 1 }));
    this.params = extents.map(() => new UniformStruct(device, 'ShadowParams', { viewProj: 'mat4x4f', centre: 'vec2f', extent: 'f32', grid: 'u32', relief: 'vec4f' }));
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.repeat = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' });
    const head = this.params[0].wgsl + '@group(0) @binding(0) var<uniform> P: ShadowParams;\n';
    const bodyModule = compileModule(device, 'shadow.bodies', `${head}
@group(0) @binding(1) var<storage, read> M: array<mat4x4f>;
@vertex fn vs(@location(0) p: vec3f, @builtin(instance_index) i: u32) -> @builtin(position) vec4f { return P.viewProj * M[i] * vec4f(p, 1.0); }`);
    const sandModule = compileModule(device, 'shadow.sand', `${head}
@group(0) @binding(1) var heights: texture_2d<f32>;
@group(0) @binding(2) var smp: sampler;
@group(0) @binding(3) var detail: texture_2d<f32>;
@group(0) @binding(4) var detailSmp: sampler;
// The sand as sand_fragment draws it: the main grid plus the fine relief around the visitor (bed_relief in
// materials/sand.wgsl). The main grid alone is no stand-in near the eye: around a loose stone it holds the sand
// the stone pushed aside as a rim a hand high, which the relief takes away again where the stone was placed, and
// that unseen rim threw a crescent of shadow round the stone. The relief at its finest level: the
// coarser ones fill such narrow cuts half up again, and their rims still threw thin lines.
fn drawn(xz: vec2f) -> f32 {
  let h = textureSampleLevel(heights, smp, xz / ${DOMAIN}.0 + 0.5, 0.0).x;
  let w = P.relief;
  // Zero in the wide cascade, see encode.
  if (w.z <= 0.0) { return h; }
  let e = abs(xz - w.xy) / w.z;
  let inside = 0.5 * ${DOMAIN}.0 - max(abs(xz.x), abs(xz.y));
  let fade = (1.0 - smoothstep(0.40, 0.485, max(e.x, e.y))) * smoothstep(0.1, 3.0, inside);
  if (fade <= 0.0) { return h; }
  return h + fade * textureSampleLevel(detail, detailSmp, xz / w.z, 0.0).x;
}
@vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  let cols = P.grid + 1u;
  let cell = vec2u(vi % cols, vi / cols);
  let g = vec2f(cell) / f32(P.grid) * 2.0 - 1.0;
  let xz = P.centre + g * P.extent;
  // Outside the simulated square the clamped texture would carry the rim on as a flat lid, and the
  // bed there falls away (sea_depth_far in ocean/seaSample.ts), so the lid would shade it. Let the
  // caster drop faster than that bed instead.
  let out = length(max(abs(xz) - vec2f(${DOMAIN}.0 * 0.5), vec2f(0.0)));
  // A triangle of this coarse grid (7 cm near the eye) stretched from a tower to the ground before it
  // would stand a cell out from the drawn wall and shade its lower part in teeth. The lowest of the
  // heights a cell around keeps the caster inside the sand; the sand shades itself near the eye anyway, by
  // marching over its drawn surface (bed_sunShadow in materials/sand.wgsl).
  let d = 2.0 * P.extent / f32(P.grid);
  var low = drawn(xz);
  low = min(low, min(drawn(xz + vec2f(d, 0.0)), drawn(xz - vec2f(d, 0.0))));
  low = min(low, min(drawn(xz + vec2f(0.0, d)), drawn(xz - vec2f(0.0, d))));
  let y = low - out;
  return P.viewProj * vec4f(xz.x, y - 0.02, xz.y, 1.0);
}`);
    const depthStencil: GPUDepthStencilState = { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 1.6 };
    this.bodies = device.createRenderPipeline({ label: 'shadow.bodies', layout: 'auto', vertex: { module: bodyModule, entryPoint: 'vs', buffers: [BodyPool.vertexLayout] }, primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil });
    this.sand = device.createRenderPipeline({ label: 'shadow.sand', layout: 'auto', vertex: { module: sandModule, entryPoint: 'vs' }, primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil });
    this.bodyGroups = this.params.map((p) => device.createBindGroup({ layout: this.bodies.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: p.buffer } }, { binding: 1, resource: { buffer: pool.matrices } }] }));
    const n = this.grid;
    const cols = n + 1;
    const idx = new Uint32Array(n * n * 6);
    for (let y = 0, o = 0; y < n; y++) {
      const row = y * cols;
      for (let x = 0; x < n; x++) {
        const a = row + x;
        idx[o++] = a; idx[o++] = a + cols; idx[o++] = a + 1;
        idx[o++] = a + 1; idx[o++] = a + cols; idx[o++] = a + cols + 1;
      }
    }
    this.sandIndices = device.createBuffer({ label: 'shadow.sandIndices', size: idx.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.sandIndices, 0, idx);
    this.camera.coordinateSystem = WebGPUCoordinateSystem;
  }

  encode(encoder: GPUCommandEncoder, sun: Vector3, eye: Vector3, forward: Vector3, sandHeight: GPUTexture, relief: ShadowRelief, profiler?: Profiler): void {
    if (this.sandTexture !== sandHeight || this.reliefTexture !== relief.texture) {
      this.sandGroups = this.params.map((p) => this.device.createBindGroup({
        layout: this.sand.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: p.buffer } }, { binding: 1, resource: sandHeight.createView() }, { binding: 2, resource: this.sampler },
          { binding: 3, resource: relief.texture.createView() }, { binding: 4, resource: this.repeat }],
      }));
      this.sandTexture = sandHeight;
      this.reliefTexture = relief.texture;
    }
    const w = relief.window;
    const cam = this.camera;
    const look = this._look.set(forward.x, 0, forward.z).normalize();
    const target = this._target;
    const right = this._right;
    const up = this._up;
    const vp = this._vp;
    for (let c = 0; c < CASCADES; c++) {
      const e = this.extents[c];
      // Place the volume ahead of the viewer, then snap it to whole texels.
      target.set(eye.x, 0, eye.z).addScaledVector(look, e * 0.62);
      if (c === CASCADES - 1) target.multiplyScalar(0.35);
      cam.left = -e; cam.right = e; cam.top = e; cam.bottom = -e; cam.near = 0; cam.far = RANGE;
      cam.up.set(0, 1, 0);
      if (Math.abs(sun.y) > 0.999) cam.up.set(0, 0, 1);
      cam.position.copy(target).addScaledVector(sun, RANGE / 2);
      cam.lookAt(target);
      cam.updateMatrixWorld();
      const texel = (2 * e) / this.size;
      right.setFromMatrixColumn(cam.matrixWorld, 0);
      up.setFromMatrixColumn(cam.matrixWorld, 1);
      const ox = target.dot(right);
      const oy = target.dot(up);
      cam.position.addScaledVector(right, Math.round(ox / texel) * texel - ox).addScaledVector(up, Math.round(oy / texel) * texel - oy);
      cam.updateMatrixWorld();
      cam.updateProjectionMatrix();
      vp.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse.copy(cam.matrixWorld).invert());
      // The relief only in the close cascade: the wide one's cells (36 cm) step over cuts that narrow, and its
      // lowest height of a cell around stays below them anyway.
      const near = c === 0 ? [w[0], w[1], w[2], w[3]] : [0, 0, 0, 0];
      this.params[c].set({ viewProj: vp, centre: [target.x, target.z], extent: e * 1.5, grid: this.grid, relief: near }).flush();
      this.matrices[c].set(0.5, 0, 0, 0.5, 0, -0.5, 0, 0.5, 0, 0, 1, 0, 0, 0, 0, 1).multiply(vp);

      const pass = encoder.beginRenderPass({
        label: `shadow.${c}`, ...(profiler?.pass('shadow') as object), colorAttachments: [],
        depthStencilAttachment: { view: this.views[c], depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
      });
      pass.setPipeline(this.sand);
      pass.setBindGroup(0, this.sandGroups[c]);
      pass.setIndexBuffer(this.sandIndices, 'uint32');
      pass.drawIndexed(this.grid * this.grid * 6);
      pass.setPipeline(this.bodies);
      pass.setBindGroup(0, this.bodyGroups[c]);
      this.pool.bindGeometry(pass);
      for (const b of this.pool.bodies) {
        if (!b.visible || !b.castShadow) continue;
        const lod = Math.min(c === 0 ? 1 : 2, b.shape.lods.length - 1);
        BodyPool.draw(pass, b.shape.lods[Math.max(lod, 0)] ?? b.shape.low, b.slot);
      }
      pass.end();
    }
  }

  /**
   * WGSL: shadow_sun(map, m0, m1, extents, p, n, noise) -> 0..1
   * Percentage closer soft shadows; `noise` rotates the kernel per pixel and frame.
   */
  static readonly wgsl = /* wgsl */ `
const SHADOW_SEARCH = array<vec2f, 8>(
  vec2f(0.25000, 0.00000), vec2f(-0.31929, 0.29250), vec2f(0.04887, -0.55688), vec2f(0.40244, 0.52492),
  vec2f(-0.73854, -0.13064), vec2f(0.69960, -0.44503), vec2f(-0.23400, 0.87048), vec2f(-0.44627, -0.85927)
);
const SHADOW_PCF = array<vec2f, 12>(
  vec2f(0.20412, 0.00000), vec2f(-0.26070, 0.23882), vec2f(0.03990, -0.45469), vec2f(0.32859, 0.42859),
  vec2f(-0.60301, -0.10666), vec2f(0.57122, -0.36337), vec2f(-0.19106, 0.71075), vec2f(-0.36438, -0.70159),
  vec2f(0.79056, 0.28871), vec2f(-0.82244, 0.33949), vec2f(0.39647, -0.84724), vec2f(0.29298, 0.93407)
);
fn shadow_depth(map: texture_depth_2d_array, uv: vec2f, layer: i32, size: f32) -> vec4f {
  // Raw depths of the 2 x 2 footprint, filtered by hand because the comparison is soft.
  let p = uv * size - 0.5;
  let i = vec2i(floor(p));
  return vec4f(textureLoad(map, i, layer, 0), textureLoad(map, i + vec2i(1, 0), layer, 0),
               textureLoad(map, i + vec2i(0, 1), layer, 0), textureLoad(map, i + vec2i(1, 1), layer, 0));
}
fn shadow_compare(map: texture_depth_2d_array, uv: vec2f, layer: i32, size: f32, z: f32) -> f32 {
  let f = fract(uv * size - 0.5);
  let lit = step(vec4f(z), shadow_depth(map, uv, layer, size));
  return mix(mix(lit.x, lit.y, f.x), mix(lit.z, lit.w, f.x), f.y);
}
fn shadow_sun(map: texture_depth_2d_array, m0: mat4x4f, m1: mat4x4f, extents: vec2f, p: vec3f, n: vec3f, noise: f32) -> f32 {
  let size = f32(textureDimensions(map).x);
  var layer = 0;
  var half = extents.x;
  var q = (m0 * vec4f(p + n * 0.006, 1.0)).xyz;
  if (any(abs(q.xy - 0.5) > vec2f(0.48))) {
    layer = 1;
    half = extents.y;
    q = (m1 * vec4f(p + n * 0.03, 1.0)).xyz;
    if (any(abs(q.xy - 0.5) > vec2f(0.495)) || q.z > 1.0 || q.z < 0.0) { return 1.0; }
  }
  let perMetre = 0.5 / half;          // uv per metre
  let range = ${RANGE}.0;             // metres per depth unit
  let bias = select(0.004, 0.02, layer == 1) / range;
  let a = noise * 6.2831853;
  let rot = mat2x2f(cos(a), sin(a), -sin(a), cos(a));
  // Blocker search over the largest penumbra we care about.
  let search = 0.10 * perMetre;
  var blockers = 0.0;
  var depthSum = 0.0;
  for (var i = 0; i < 8; i++) {
    let o = rot * SHADOW_SEARCH[i] * search;
    let d = textureLoad(map, vec2i((q.xy + o) * size), layer, 0);
    if (d < q.z - bias) { blockers += 1.0; depthSum += d; }
  }
  if (blockers < 0.5) { return 1.0; }
  let gap = max(q.z - depthSum / blockers, 0.0) * range;
  // Half the angular width of the sun is 0.0047 rad, slightly widened for haze.
  let radius = clamp(gap * 0.0062, 0.0012, 0.12) * perMetre + 0.7 / size;
  var lit = 0.0;
  for (var i = 0; i < 12; i++) {
    lit += shadow_compare(map, q.xy + rot * SHADOW_PCF[i] * radius, layer, size, q.z - bias);
  }
  return lit / 12.0;
}`;
}
