/**
 * The bucket in the visitor's hands: a red toy pail turned on a lathe, its handle, and the water in it as a
 * flat surface cut by the walls and the bottom. In the hands it is no body of the physics and does not push
 * the water aside: the controls take water out of the solver and pour it back instead. Set down it is one
 * (src/physics/PailBody.ts), whose instance in the body pool leaves its print and moves the water; it is
 * still drawn here. Not drawn from the body pool, it draws its own shadow into the sun's shadow map, as the
 * plants do.
 */
import { BufferAttribute, BufferGeometry, DoubleSide, LatheGeometry, Matrix4, TorusGeometry, Vector2, Vector3 } from 'three/webgpu';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { PAIL, type PailPose } from '../app/controls/Bucket.ts';
import { compileModule, renderPipeline } from '../gpu/kernel.ts';
import type { Profiler } from '../gpu/profiler.ts';
import { UniformStruct } from '../gpu/struct.ts';
import type { Body } from './BodyPool.ts';
import { SolidSet } from './Solids.ts';
import type { View } from './View.ts';

const { bottom: BOTTOM, rim: RIM, height: HEIGHT, wall: WALL } = PAIL;
/** The handle turns about pins this far below the rim. */
const PIN = 0.022;
/** Points around the water surface, and room for the two more that the bottom or the rim cut in. */
const RING = 48;
const SLOTS = RING + 8;
const SLOPE = (RIM - BOTTOM) / HEIGHT;

const f = (v: number): string => v.toFixed(5);
const CODE = `fn pail_skin(local: vec3f, p: vec3f, n: vec3f, data: vec4f, wet: f32, pixel: vec4f) -> Solid {
  if (data.x > 1.5) {
    // The water: dark and glossy over the red bottom, with small ripples.
    let t = frame_eye().w;
    let w = vec2f(sin(local.x * 95.0 + local.z * 30.0 + t * 7.0), sin(local.z * 85.0 - local.x * 25.0 - t * 6.0)) * 0.05;
    let deep = smoothstep(0.0, 0.14, data.y);
    return Solid(mix(vec3f(0.16, 0.035, 0.03), vec3f(0.02, 0.045, 0.05), deep), normalize(n + vec3f(w.x, 0.0, w.y)), 0.04, 0.02, 1.0);
  }
  if (data.x > 0.5) { return Solid(vec3f(0.74, 0.72, 0.66), n, 0.42, 0.04, 1.0); }
  // Red toy plastic; inside, the walls hide most of the sky.
  let outer = ${f(BOTTOM)} + ${f(SLOPE)} * clamp(local.y, 0.0, ${f(HEIGHT)});
  let inside = smoothstep(-0.0012, -0.003, length(local.xz) - outer) * step(${f(WALL * 0.5)}, local.y);
  let open = mix(1.0, 0.3 + 0.55 * clamp(local.y / ${f(HEIGHT)}, 0.0, 1.0), inside);
  return Solid(vec3f(0.56, 0.055, 0.04), n, mix(0.36, 0.16, wet), 0.045, open);
}`;

/** Outside up, over the rolled rim, inside down; radius and height in metres. */
function profile(): Vector2[] {
  const wall = (y: number, inset: number): number => BOTTOM + SLOPE * y - inset;
  const points: [number, number][] = [
    [0, 0], [BOTTOM - 0.007, 0], [BOTTOM - 0.002, 0.0012], [wall(0.006, 0), 0.006],
    [wall(0.06, 0), 0.06], [wall(0.12, 0), 0.12], [wall(HEIGHT - 0.012, 0), HEIGHT - 0.012],
    [RIM + 0.0035, HEIGHT - 0.0095], [RIM + 0.0052, HEIGHT - 0.0045], [RIM + 0.0038, HEIGHT - 0.0002], [RIM - 0.0005, HEIGHT + 0.0012], [RIM - WALL, HEIGHT - 0.003],
    [wall(HEIGHT - 0.012, WALL), HEIGHT - 0.012], [wall(0.12, WALL), 0.12], [wall(0.06, WALL), 0.06], [wall(WALL + 0.006, WALL), WALL + 0.006],
    [wall(WALL, WALL) - 0.006, WALL], [0, WALL],
  ];
  return points.map(([r, y]) => new Vector2(r, y));
}

function lean(g: BufferGeometry): BufferGeometry {
  g.deleteAttribute('uv');
  return mergeVertices(g);
}

/** Instances drawn from here, not from the body pool; dry plastic (Body.wet all zero). */
const hold = (): Body => ({ matrix: new Matrix4(), visible: false, wet: new Float32Array(8) }) as unknown as Body;

/** Shadow map uv and depth back to clip space, see SunShadow.matrices. */
const UNBIAS = new Matrix4().set(2, 0, 0, -1, 0, -2, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1);

/** The pail in both cascades of the sun's shadow map. View.render draws its extras right after the sun shadow. */
class PailShadow {
  /** Compiled on the side while loading (gpu/kernel.ts); the bind groups follow at the first shadow. */
  private readonly pipeline: () => GPURenderPipeline;
  private readonly cascades: UniformStruct<any>[];
  private groups: GPUBindGroup[] | null = null;
  private readonly targets: GPUTextureView[];
  private readonly vertices: GPUBuffer;
  private readonly indices: GPUBuffer;
  private readonly count: number;
  private readonly vp = new Matrix4();

  constructor(private readonly device: GPUDevice, private readonly view: View, shape: BufferGeometry, private readonly body: Body) {
    const sun = view.shadow;
    this.cascades = sun.extents.map(() => new UniformStruct(device, 'PailShadow', { viewProj: 'mat4x4f' }));
    const module = compileModule(device, 'pail.shadow', `${this.cascades[0].wgsl}
@group(0) @binding(0) var<uniform> P: PailShadow;
@vertex fn vs(@location(0) p: vec3f) -> @builtin(position) vec4f { return P.viewProj * vec4f(p, 1.0); }`);
    this.pipeline = renderPipeline(device, {
      label: 'pail.shadow', layout: 'auto',
      vertex: { module, entryPoint: 'vs', buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 1.6 },
    });
    this.targets = sun.extents.map((_, c) => sun.texture.createView({ dimension: '2d', baseArrayLayer: c, arrayLayerCount: 1 }));
    const position = Float32Array.from(shape.getAttribute('position').array);
    const index = Uint32Array.from(shape.getIndex()!.array);
    this.vertices = device.createBuffer({ label: 'pail.shadow.vertices', size: position.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.vertices, 0, position);
    this.indices = device.createBuffer({ label: 'pail.shadow.indices', size: index.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.indices, 0, index);
    this.count = index.length;
  }

  encode(encoder: GPUCommandEncoder, profiler?: Profiler): void {
    if (!this.body.visible) return;
    const sun = this.view.shadow;
    const pipeline = this.pipeline();
    this.groups ??= this.cascades.map((u) => this.device.createBindGroup({ label: 'pail.shadow', layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: u.buffer } }] }));
    for (let c = 0; c < this.cascades.length; c++) {
      this.vp.multiplyMatrices(UNBIAS, sun.matrices[c]).multiply(this.body.matrix);
      this.cascades[c].set({ viewProj: this.vp }).flush();
      const pass = encoder.beginRenderPass({
        label: `pail.shadow.${c}`, ...(profiler?.pass('pail.shadow') as object), colorAttachments: [],
        depthStencilAttachment: { view: this.targets[c], depthLoadOp: 'load', depthStoreOp: 'store' },
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, this.groups[c]);
      pass.setVertexBuffer(0, this.vertices);
      pass.setIndexBuffer(this.indices, 'uint32');
      pass.drawIndexed(this.count);
      pass.end();
    }
  }
}

export class Pail {
  private readonly pail = hold();
  private readonly handle = hold();
  private readonly water = hold();
  private readonly waterData: [number, number, number, number] = [2, 0, 0, 0];
  private readonly surface = new BufferGeometry();
  private readonly positions = new Float32Array((SLOTS + 1) * 3);
  private readonly normals = new Float32Array((SLOTS + 1) * 3);
  private readonly x = new Vector3();
  private readonly y = new Vector3();
  private readonly z = new Vector3();
  private readonly poly: number[] = [];
  private readonly cut: number[] = [];

  constructor(view: View, device: GPUDevice) {
    const skin = view.surfaces.solid({ name: 'pail_skin', params: '', args: {}, call: '', code: CODE });
    skin.side = DoubleSide;
    const low = lean(new LatheGeometry(profile(), 22));
    const body = view.solids.add(new SolidSet([lean(new LatheGeometry(profile(), 56)), low], skin, 0.36, 1));
    body.add(this.pail, [0, 0, 0, 0]);
    view.extras.push(new PailShadow(device, view, low, this.pail));
    const handle = view.solids.add(new SolidSet([lean(new TorusGeometry(RIM + 0.006, 0.0028, 6, 28, Math.PI)), lean(new TorusGeometry(RIM + 0.006, 0.003, 4, 14, Math.PI))], skin, 0.14, 1));
    handle.add(this.handle, [1, 0, 0, 0]);
    const index: number[] = [];
    for (let i = 1; i <= SLOTS; i++) index.push(0, i, (i % SLOTS) + 1);
    this.surface.setIndex(index);
    this.surface.setAttribute('position', new BufferAttribute(this.positions, 3));
    this.surface.setAttribute('normal', new BufferAttribute(this.normals, 3));
    const water = view.solids.add(new SolidSet([this.surface], skin, 0.3, 1));
    water.add(this.water, this.waterData);
  }

  /** Every frame, from the controls. */
  show(pose: PailPose): void {
    const { pail, handle, water, x, y, z } = this;
    pail.visible = handle.visible = pose.visible;
    if (!pose.visible) { water.visible = false; return; }
    const { top, axis, side } = pose;
    x.set(side.x, side.y, side.z);
    y.set(axis.x, axis.y, axis.z);
    z.crossVectors(x, y);
    pail.matrix.makeBasis(x, y, z).setPosition(top.x - axis.x * HEIGHT, top.y - axis.y * HEIGHT, top.z - axis.z * HEIGHT);
    water.matrix.copy(pail.matrix);
    // The handle stands up from its pins as far as they let it; set down, it has fallen over to one side.
    y.set(0, 1, 0).addScaledVector(x, -x.y);
    if (y.lengthSq() < 1e-6) y.set(axis.x, axis.y, axis.z);
    y.normalize();
    z.crossVectors(x, y);
    if (pose.handle > 1e-3) {
      const c = Math.cos(pose.handle), s = Math.sin(pose.handle);
      y.multiplyScalar(c).addScaledVector(z, s);
      z.crossVectors(x, y);
    }
    handle.matrix.makeBasis(x, y, z).setPosition(top.x - axis.x * PIN, top.y - axis.y * PIN, top.z - axis.z * PIN);
    water.visible = this.level(pose);
  }

  /** Shapes the water surface in the pail's own frame; false when there is none to see. */
  private level(pose: PailPose): boolean {
    const { surface: n, axis, side } = pose;
    if (pose.water < 2e-5 || pose.submerged) return false;
    // The surface normal in the frame of the pail: x along the pins, y along the axis, z = x cross y.
    const nx = n.x * side.x + n.y * side.y + n.z * side.z;
    const ny = n.x * axis.x + n.y * axis.y + n.z * axis.z;
    const nz = n.x * (side.y * axis.z - side.z * axis.y) + n.y * (side.z * axis.x - side.x * axis.z) + n.z * (side.x * axis.y - side.y * axis.x);
    if (ny < 0.15) return false;
    const middle = WALL + pose.level;
    const r0 = BOTTOM - WALL;
    const poly = this.poly;
    poly.length = 0;
    for (let k = 0; k < RING; k++) {
      const a = (2 * Math.PI * k) / RING;
      const c = (nx * Math.cos(a) + nz * Math.sin(a)) / ny;
      // On the plane and on the inner wall, which widens upwards.
      const h = (middle - c * r0 + c * SLOPE * WALL) / (1 + c * SLOPE);
      const r = r0 + SLOPE * (h - WALL);
      poly.push(r * Math.cos(a), h, r * Math.sin(a));
    }
    // The bottom and the rim cut it off.
    this.clip(WALL + 0.0015, 1);
    this.clip(HEIGHT - 0.003, -1);
    const count = poly.length / 3;
    if (count < 3) return false;
    const { positions: p, normals: m } = this;
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < count; i++) { cx += poly[i * 3]; cy += poly[i * 3 + 1]; cz += poly[i * 3 + 2]; }
    p[0] = cx / count; p[1] = cy / count; p[2] = cz / count;
    for (let i = 0; i < SLOTS; i++) {
      const j = Math.min(i, count - 1) * 3;
      p.set([poly[j], poly[j + 1], poly[j + 2]], (i + 1) * 3);
    }
    const l = Math.hypot(nx, ny, nz);
    for (let i = 0; i <= SLOTS; i++) m.set([nx / l, ny / l, nz / l], i * 3);
    (this.surface.getAttribute('position') as BufferAttribute).needsUpdate = true;
    (this.surface.getAttribute('normal') as BufferAttribute).needsUpdate = true;
    this.waterData[1] = Math.max(0, pose.level);
    return true;
  }

  /** Keeps the part of the polygon with `sign` * (height - limit) >= 0. */
  private clip(limit: number, sign: number): void {
    const { poly, cut } = this;
    cut.length = 0;
    const n = poly.length / 3;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const a = sign * (poly[i * 3 + 1] - limit), b = sign * (poly[j * 3 + 1] - limit);
      if (a >= 0) cut.push(poly[i * 3], poly[i * 3 + 1], poly[i * 3 + 2]);
      if ((a >= 0) !== (b >= 0)) {
        const t = a / (a - b);
        for (let k = 0; k < 3; k++) cut.push(poly[i * 3 + k] + (poly[j * 3 + k] - poly[i * 3 + k]) * t);
      }
    }
    poly.length = 0;
    poly.push(...cut.slice(0, SLOTS * 3));
  }
}
