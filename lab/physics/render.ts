/** Plain lit picture of sand, water and bodies: enough to judge contact, depth and motion. Raw WebGPU. */
import { PerspectiveCamera, Matrix4, Vector3, WebGPUCoordinateSystem, OrthographicCamera } from 'three/webgpu';
import { DOMAIN } from '../../src/app/contracts.ts';
import { compileModule, toBinding, type Resource } from '../../src/gpu/kernel.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { makeTexture } from '../../src/gpu/textures.ts';
import { BodyPool } from '../../src/render/BodyPool.ts';
import type { World } from '../../src/sim/World.ts';

const CODE = /* wgsl */ `
@group(0) @binding(0) var<uniform> V: ViewParams;
@group(0) @binding(1) var sandHeight: texture_2d<f32>;
@group(0) @binding(2) var sandState: texture_2d<f32>;
@group(0) @binding(3) var surface: texture_2d<f32>;
@group(0) @binding(4) var slope: texture_2d<f32>;
@group(0) @binding(5) var foam: texture_2d<f32>;
@group(0) @binding(6) var drift: texture_2d<f32>;
@group(0) @binding(7) var shadowMap: texture_depth_2d;
@group(0) @binding(8) var smp: sampler;
@group(0) @binding(9) var shadowSmp: sampler_comparison;
@group(0) @binding(10) var<storage, read> M: array<mat4x4f>;
@group(0) @binding(11) var<storage, read> tint: array<vec4f>;

const DOMAIN = ${DOMAIN}.0;
fn uv_of(p: vec2f) -> vec2f { return p / DOMAIN + 0.5; }
fn hash(p: vec2f) -> f32 { var q = fract(vec3f(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
fn vnoise(p: vec2f) -> f32 { let i = floor(p); let f = p - i; let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2f(1, 0)), u.x), mix(hash(i + vec2f(0, 1)), hash(i + vec2f(1, 1)), u.x), u.y); }
fn lace(p: vec2f) -> f32 { return 0.5 * vnoise(p * 5.0) + 0.3 * vnoise(p * 13.0) + 0.2 * vnoise(p * 37.0); }

fn lit(p: vec3f, n: vec3f) -> f32 {
  let q = V.shadow * vec4f(p + n * 0.012, 1.0);
  let uv = q.xy * vec2f(0.5, -0.5) + 0.5;
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return 1.0; }
  var s = 0.0;
  for (var y = -1; y <= 1; y++) { for (var x = -1; x <= 1; x++) { s += textureSampleCompareLevel(shadowMap, shadowSmp, uv + vec2f(f32(x), f32(y)) * 0.8 / 2048.0, q.z - 0.0012); } }
  return s / 9.0;
}
fn shade(p: vec3f, n: vec3f, albedo: vec3f, gloss: f32) -> vec3f {
  let e = normalize(V.eye.xyz - p);
  let sun = max(dot(n, V.sun.xyz), 0.0) * lit(p, n);
  let sky = mix(vec3f(0.42, 0.36, 0.30), vec3f(0.55, 0.70, 0.95), 0.5 + 0.5 * n.y);
  let h = normalize(e + V.sun.xyz);
  let spec = pow(max(dot(n, h), 0.0), mix(12.0, 220.0, gloss)) * mix(0.04, 0.9, gloss) * sun;
  return albedo * (sun * vec3f(2.9, 2.7, 2.35) + 0.62 * sky) + spec;
}

struct GroundV { @builtin(position) pos: vec4f, @location(0) p: vec3f }
fn grid(i: u32, inner: bool) -> vec2f {
  let n = u32(V.grid.z);
  let cell = i / 6u;
  let corner = array<vec2u, 6>(vec2u(0, 0), vec2u(0, 1), vec2u(1, 0), vec2u(1, 0), vec2u(0, 1), vec2u(1, 1))[i % 6u];
  let at = (vec2f(vec2u(cell % n, cell / n) + corner) / f32(n) - 0.5);
  if (inner) { return V.grid.xy + at * V.grid.w; }
  return at * DOMAIN * 0.9999;
}
fn inside(p: vec2f) -> bool { return max(abs(p.x - V.grid.x), abs(p.y - V.grid.y)) < 0.5 * V.grid.w - 0.06; }

@vertex fn sandVs(@builtin(vertex_index) i: u32, @builtin(instance_index) k: u32) -> GroundV {
  let p = grid(i, k == 0u);
  let y = textureSampleLevel(sandHeight, smp, uv_of(p), 0.0).x;
  let w = vec3f(p.x, y, p.y);
  return GroundV(V.viewProj * vec4f(w, 1.0), vec3f(w.xy, w.z + select(0.0, 1000.0, k == 1u)));
}
@fragment fn sandFs(v: GroundV) -> @location(0) vec4f {
  var p = v.p;
  if (p.z > 500.0) { p.z -= 1000.0; if (inside(p.xz)) { discard; } }
  let uv = uv_of(p.xz);
  let e = vec2f(1.0 / f32(textureDimensions(sandHeight).x), 0.0);
  let gx = textureSampleLevel(sandHeight, smp, uv + e.xy, 0.0).x - textureSampleLevel(sandHeight, smp, uv - e.xy, 0.0).x;
  let gz = textureSampleLevel(sandHeight, smp, uv + e.yx, 0.0).x - textureSampleLevel(sandHeight, smp, uv - e.yx, 0.0).x;
  let d = 2.0 * e.x * DOMAIN;
  let grain = vec2f(vnoise(p.xz * 220.0) - 0.5, vnoise(p.zx * 220.0 + 7.0) - 0.5) * 0.22;
  let n = normalize(vec3f(-gx / d + grain.x, 1.0, -gz / d + grain.y));
  let s = textureSampleLevel(sandState, smp, uv, 0.0);
  var c = mix(vec3f(0.60, 0.48, 0.34), vec3f(0.27, 0.19, 0.12), s.x) * (0.85 + 0.3 * vnoise(p.xz * 90.0));
  let film = smoothstep(0.1, 0.9, s.y);
  return vec4f(shade(p, n, c, 0.75 * film), 1.0);
}

@vertex fn waterVs(@builtin(vertex_index) i: u32, @builtin(instance_index) k: u32) -> GroundV {
  let p = grid(i, k == 0u);
  let s = textureSampleLevel(surface, smp, uv_of(p), 0.0).xy;
  let w = vec3f(p.x, s.x - select(0.0, 0.004, s.y < 0.0004), p.y);
  return GroundV(V.viewProj * vec4f(w, 1.0), vec3f(w.xy, w.z + select(0.0, 1000.0, k == 1u)));
}
@fragment fn waterFs(v: GroundV, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  var p = v.p;
  if (p.z > 500.0) { p.z -= 1000.0; if (inside(p.xz)) { discard; } }
  let uv = uv_of(p.xz);
  let depth = textureSampleLevel(surface, smp, uv, 0.0).y;
  let cover = smoothstep(0.0008, 0.005, depth);
  if (cover <= 0.0) { discard; }
  let g = textureSampleLevel(slope, smp, uv, 0.0).xy;
  let rip = vec2f(vnoise(p.xz * 9.0 + V.sun.w * 0.8) - 0.5, vnoise(p.zx * 11.0 - V.sun.w * 0.9) - 0.5) * 0.06 * smoothstep(0.01, 0.2, depth);
  let n = normalize(vec3f(-g.x + rip.x, 1.0, -g.y + rip.y));
  let e = normalize(V.eye.xyz - p);
  let fres = 0.02 + 0.98 * pow(1.0 - max(dot(n, e), 0.0), 5.0);
  let r = reflect(-e, n);
  let sky = mix(vec3f(0.80, 0.86, 0.92), vec3f(0.24, 0.46, 0.80), smoothstep(0.0, 0.6, r.y));
  let shadow = lit(p, vec3f(0.0, 1.0, 0.0));
  let spec = pow(max(dot(r, V.sun.xyz), 0.0), 350.0) * 6.0 * shadow;
  let path = depth / max(dot(n, e), 0.25);
  let tr = exp(-path * 0.9);
  let body = vec3f(0.05, 0.25, 0.27) * (0.45 + 0.75 * shadow);
  let w = textureSampleLevel(drift, smp, uv, 0.0);
  let f = textureSampleLevel(foam, smp, uv, 0.0);
  let pattern = mix(lace(p.xz - w.xy), lace(p.xz - w.zw + 13.7), V.eye.w);
  let white = smoothstep(1.0 - clamp(f.x, 0.0, 1.0), 1.25 - clamp(f.x, 0.0, 1.0) * 0.9, pattern + 0.12) * smoothstep(0.02, 0.1, f.x);
  let alpha = clamp(max((1.0 - tr) * 0.92, fres) * cover, 0.0, 1.0);
  var c = mix(body, sky, fres / max(alpha, 1e-3) * step(0.001, alpha) * 0.9) + spec / max(alpha, 0.1);
  let a = max(alpha, white * 0.95 * cover);
  c = mix(c, vec3f(0.95, 0.96, 0.97) * (0.55 + 1.25 * shadow * max(dot(n, V.sun.xyz), 0.0)), white);
  return vec4f(c, a);
}

struct BodyV { @builtin(position) pos: vec4f, @location(0) p: vec3f, @location(1) local: vec3f, @location(2) @interpolate(flat) id: u32 }
@vertex fn bodyVs(@location(0) q: vec3f, @builtin(instance_index) i: u32) -> BodyV {
  let w = M[i] * vec4f(q, 1.0);
  return BodyV(V.viewProj * w, w.xyz, q, i);
}
@fragment fn bodyFs(v: BodyV) -> @location(0) vec4f {
  let flatN = normalize(cross(dpdx(v.p), dpdy(v.p)));
  var n = select(-flatN, flatN, dot(flatN, V.eye.xyz - v.p) > 0.0);
  let t = tint[v.id];
  var c = t.rgb;
  let wetLine = textureSampleLevel(foam, smp, uv_of(v.p.xz), 0.0).w;
  var gloss = 0.12;
  if (t.w > 100.0) {
    // Beach ball: coloured segments show how it turns.
    let a = atan2(v.local.z, v.local.x) / 6.2831853 + 0.5;
    let k = i32(floor(a * 6.0));
    c = select(select(vec3f(0.90, 0.90, 0.88), vec3f(0.85, 0.12, 0.10), k % 2 == 0), vec3f(0.08, 0.25, 0.75), k == 3);
    if (abs(normalize(v.local).y) > 0.93) { c = vec3f(0.95, 0.75, 0.10); }
    gloss = 0.6;
  } else {
    c *= 0.75 + 0.5 * vnoise(v.local.xy * 34.0 / max(t.w, 0.02) + v.local.z * 21.0 / max(t.w, 0.02));
    let wet = smoothstep(0.015, -0.01, v.p.y - wetLine);
    c = mix(c, c * c * 0.9 + 0.01, wet); gloss = mix(0.12, 0.7, wet);
  }
  return vec4f(shade(v.p, n, c, gloss), 1.0);
}
@vertex fn shadowVs(@location(0) q: vec3f, @builtin(instance_index) i: u32) -> @builtin(position) vec4f { return V.shadow * M[i] * vec4f(q, 1.0); }

@vertex fn skyVs(@builtin(vertex_index) i: u32) -> GroundV {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0;
  return GroundV(vec4f(p, 0.0, 1.0), vec3f(p, 0.0));
}
@fragment fn skyFs(v: GroundV) -> @location(0) vec4f { return vec4f(mix(vec3f(0.80, 0.86, 0.92), vec3f(0.30, 0.52, 0.85), smoothstep(-0.2, 1.0, v.p.y)), 1.0); }
`;

const TONE = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0); }
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let c = textureLoad(src, vec2i(p.xy), 0).rgb * 0.62;
  let t = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  return vec4f(pow(clamp(t, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2)), 1.0);
}`;

const FORMAT: GPUTextureFormat = 'rgba16float';
const SAMPLES = 4;

export class LabView {
  readonly camera = new PerspectiveCamera(45, 1, 0.03, 400);
  /** Colour rgb and, in w, size of the pattern; w > 100 marks a beach ball. */
  readonly tints = new Float32Array(512 * 4).fill(0.4);
  sun = new Vector3(-0.55, 0.62, -0.38).normalize();
  /** Centre and width of the finely tessellated area. */
  focus = { x: 0, z: -3, width: 18 };
  private readonly params: UniformStruct<any>;
  private readonly tintBuffer: GPUBuffer;
  private readonly sampler: GPUSampler;
  private readonly shadowSampler: GPUSampler;
  private readonly shadow: GPUTexture;
  private readonly layout: GPUBindGroupLayout;
  private readonly shadowLayout: GPUBindGroupLayout;
  private readonly pipes: Record<string, GPURenderPipeline> = {};
  private readonly tone: GPURenderPipeline;
  private color!: GPUTexture;
  private resolved!: GPUTexture;
  private depth!: GPUTexture;

  constructor(private readonly device: GPUDevice, private readonly context: GPUCanvasContext, format: GPUTextureFormat, private readonly world: World) {
    this.params = new UniformStruct(device, 'ViewParams', { viewProj: 'mat4x4f', shadow: 'mat4x4f', eye: 'vec4f', sun: 'vec4f', grid: 'vec4f' });
    this.tintBuffer = device.createBuffer({ label: 'lab.tints', size: this.tints.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.shadowSampler = device.createSampler({ compare: 'less', magFilter: 'linear', minFilter: 'linear' });
    this.shadow = device.createTexture({ label: 'lab.shadow', size: [2048, 2048], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const code = this.params.wgsl + CODE;
    const module = compileModule(device, 'lab.physics', code);
    const VF = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const tex = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: VF, texture: { sampleType: 'float' } });
    this.layout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: VF, buffer: { type: 'uniform' } }, tex(1), tex(2), tex(3), tex(4), tex(5), tex(6),
      { binding: 7, visibility: VF, texture: { sampleType: 'depth' } }, { binding: 8, visibility: VF, sampler: { type: 'filtering' } }, { binding: 9, visibility: VF, sampler: { type: 'comparison' } },
      { binding: 10, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } }, { binding: 11, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
    ] });
    this.shadowLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: VF, buffer: { type: 'uniform' } }, { binding: 10, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } }] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    const make = (name: string, vs: string, fs: string, o: { blend?: boolean; buffers?: GPUVertexBufferLayout[]; depth?: boolean; write?: boolean }): void => {
      this.pipes[name] = device.createRenderPipeline({
        label: `lab.${name}`, layout, vertex: { module, entryPoint: vs, buffers: o.buffers ?? [] },
        fragment: { module, entryPoint: fs, targets: [{ format: FORMAT, blend: o.blend ? { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } : undefined }] },
        primitive: { topology: 'triangle-list' }, multisample: { count: SAMPLES },
        depthStencil: { format: 'depth32float', depthCompare: o.depth === false ? 'always' : 'greater', depthWriteEnabled: o.write ?? true },
      });
    };
    make('sky', 'skyVs', 'skyFs', { depth: false, write: false });
    make('sand', 'sandVs', 'sandFs', {});
    make('body', 'bodyVs', 'bodyFs', { buffers: [BodyPool.vertexLayout] });
    make('water', 'waterVs', 'waterFs', { blend: true });
    this.pipes.shadow = device.createRenderPipeline({
      label: 'lab.shadow', layout: device.createPipelineLayout({ bindGroupLayouts: [this.shadowLayout] }),
      vertex: { module, entryPoint: 'shadowVs', buffers: [BodyPool.vertexLayout] }, primitive: { topology: 'triangle-list' },
      depthStencil: { format: 'depth32float', depthCompare: 'less', depthWriteEnabled: true, depthBias: 2, depthBiasSlopeScale: 2 },
    });
    const tm = compileModule(device, 'lab.tone', TONE);
    this.tone = device.createRenderPipeline({ label: 'lab.tone', layout: 'auto', vertex: { module: tm, entryPoint: 'vs' }, fragment: { module: tm, entryPoint: 'fs', targets: [{ format }] } });
    this.camera.coordinateSystem = WebGPUCoordinateSystem;
    (this.camera as unknown as { _reversedDepth: boolean })._reversedDepth = true;
  }

  look(eye: [number, number, number], at: [number, number, number], fov = 45): void {
    this.camera.position.set(...eye);
    this.camera.fov = fov;
    this.camera.lookAt(new Vector3(...at));
    const d = Math.hypot(eye[0] - at[0], eye[1] - at[1], eye[2] - at[2]);
    this.focus = { x: at[0], z: at[2], width: Math.min(40, Math.max(7, 4.5 * d)) };
  }

  private resize(w: number, h: number): void {
    if (this.color && this.color.width === w && this.color.height === h) return;
    this.color?.destroy(); this.depth?.destroy(); this.resolved?.destroy();
    this.color = this.device.createTexture({ label: 'lab.color', size: [w, h], format: FORMAT, sampleCount: SAMPLES, usage: GPUTextureUsage.RENDER_ATTACHMENT });
    this.depth = this.device.createTexture({ label: 'lab.depth', size: [w, h], format: 'depth32float', sampleCount: SAMPLES, usage: GPUTextureUsage.RENDER_ATTACHMENT });
    this.resolved = makeTexture(this.device, { label: 'lab.resolved', width: w, height: h, format: FORMAT, renderable: true });
  }

  render(): void {
    const { device, world, camera } = this;
    const target = this.context.getCurrentTexture();
    this.resize(target.width, target.height);
    camera.aspect = target.width / target.height;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const viewProj = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const r = this.focus.width * 0.42;
    const sunCam = new OrthographicCamera(-r, r, r, -r, 0.1, 60);
    sunCam.coordinateSystem = WebGPUCoordinateSystem;
    sunCam.position.set(this.focus.x, 0, this.focus.z).addScaledVector(this.sun, 30);
    sunCam.lookAt(this.focus.x, 0, this.focus.z);
    sunCam.updateProjectionMatrix();
    sunCam.updateMatrixWorld();
    const shadow = new Matrix4().multiplyMatrices(sunCam.projectionMatrix, sunCam.matrixWorldInverse);
    const cells = 620;
    this.params.set({
      viewProj, shadow, eye: [camera.position.x, camera.position.y, camera.position.z, world.water.driftMix],
      sun: [this.sun.x, this.sun.y, this.sun.z, world.time], grid: [this.focus.x, this.focus.z, cells, this.focus.width],
    }).flush();
    device.queue.writeBuffer(this.tintBuffer, 0, this.tints);
    world.pool.flush();
    const { water, sand } = world;
    const res: Resource[] = [this.params, sand.height.read, sand.state.read, water.surface, water.slope, water.foam.read, water.drift.read];
    const group = device.createBindGroup({ layout: this.layout, entries: [
      ...res.map((x, binding) => ({ binding, resource: toBinding(x) })),
      { binding: 7, resource: this.shadow.createView() }, { binding: 8, resource: this.sampler }, { binding: 9, resource: this.shadowSampler },
      { binding: 10, resource: { buffer: world.pool.matrices } }, { binding: 11, resource: { buffer: this.tintBuffer } },
    ] });
    const shadowGroup = device.createBindGroup({ layout: this.shadowLayout, entries: [{ binding: 0, resource: { buffer: this.params.buffer } }, { binding: 10, resource: { buffer: world.pool.matrices } }] });
    const enc = device.createCommandEncoder({ label: 'lab.view' });
    const bodies = world.pool.bodies.filter((b) => b.visible);
    const sp = enc.beginRenderPass({ label: 'lab.shadow', colorAttachments: [], depthStencilAttachment: { view: this.shadow.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 1 } });
    if (bodies.length) {
      sp.setPipeline(this.pipes.shadow);
      sp.setBindGroup(0, shadowGroup);
      world.pool.bindGeometry(sp);
      for (const b of bodies) BodyPool.draw(sp, b.shape.lods[0], b.slot);
    }
    sp.end();
    const pass = enc.beginRenderPass({
      label: 'lab.main',
      colorAttachments: [{ view: this.color.createView(), resolveTarget: this.resolved.createView(), loadOp: 'clear', storeOp: 'discard', clearValue: [0.6, 0.7, 0.8, 1] }],
      depthStencilAttachment: { view: this.depth.createView(), depthLoadOp: 'clear', depthStoreOp: 'discard', depthClearValue: 0 },
    });
    pass.setBindGroup(0, group);
    pass.setPipeline(this.pipes.sky);
    pass.draw(3);
    if (bodies.length) {
      pass.setPipeline(this.pipes.body);
      world.pool.bindGeometry(pass);
      for (const b of bodies) BodyPool.draw(pass, b.shape.lods[0], b.slot);
    }
    pass.setPipeline(this.pipes.sand);
    pass.draw(cells * cells * 6, 2);
    pass.setPipeline(this.pipes.water);
    pass.draw(cells * cells * 6, 2);
    pass.end();
    const tp = enc.beginRenderPass({ label: 'lab.tone', colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store' }] });
    tp.setPipeline(this.tone);
    tp.setBindGroup(0, device.createBindGroup({ layout: this.tone.getBindGroupLayout(0), entries: [{ binding: 0, resource: this.resolved.createView() }] }));
    tp.draw(3);
    tp.end();
    device.queue.submit([enc.finish()]);
  }
}
