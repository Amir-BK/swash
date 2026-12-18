/**
 * Geometry and transforms of every solid object, shared by the passes that only
 * need shapes: the height map of solids for the simulation and the sun shadows.
 * Visible rendering goes through three.js; this is the raw, cheap side of it.
 */
import type { BufferGeometry, Matrix4 } from 'three/webgpu';

export interface ShapeRange { firstIndex: number; indexCount: number; baseVertex: number }
export interface Shape {
  /** Finest first. */
  lods: ShapeRange[];
  /** Coarse closed mesh for the solid map. */
  low: ShapeRange;
  radius: number;
  /** Middle of the shape (of its bounding sphere) in its own space: what moves of a body that turns about it. */
  centre: [number, number, number];
}
export interface Body {
  shape: Shape;
  matrix: Matrix4;
  /** Fixed bodies are baked into the solid map once. */
  fixed: boolean;
  /** Lies on the ground and blocks the water. Otherwise it floats, falls or is carried and only displaces it. */
  rests: boolean;
  visible: boolean;
  castShadow: boolean;
  slot: number;
  /** False for bodies that leave no print in the sand, such as balls of sand that make their own heap. */
  prints?: boolean;
  /** What the stone carries of water, for SolidSet: the water plane in the frame of the mesh (normal, offset in metres), then how wet (physics/wetting.ts). */
  wet: Float32Array;
}

const STRIDE = 12;

export class BodyPool {
  readonly bodies: Body[] = [];
  /** Bumped whenever a fixed body is added or moved. */
  fixedVersion = 0;
  vertices!: GPUBuffer;
  indices!: GPUBuffer;
  readonly matrices: GPUBuffer;
  private readonly data: Float32Array<ArrayBuffer>;
  private vtx: number[] = [];
  private idx: number[] = [];
  private uploaded = false;

  constructor(private readonly device: GPUDevice, readonly capacity = 512) {
    this.matrices = device.createBuffer({ label: 'bodies', size: capacity * 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.data = new Float32Array(capacity * 16);
  }

  addGeometry(g: BufferGeometry): ShapeRange {
    const pos = g.getAttribute('position');
    const baseVertex = this.vtx.length / 3;
    for (let i = 0; i < pos.count; i++) this.vtx.push(pos.getX(i), pos.getY(i), pos.getZ(i));
    const firstIndex = this.idx.length;
    const index = g.getIndex();
    const count = index ? index.count : pos.count;
    for (let i = 0; i < count; i++) this.idx.push(index ? index.getX(i) : i);
    this.uploaded = false;
    return { firstIndex, indexCount: count, baseVertex };
  }

  addShape(lods: BufferGeometry[], low: BufferGeometry): Shape {
    low.computeBoundingSphere();
    const c = low.boundingSphere!.center;
    return { lods: lods.map((g) => this.addGeometry(g)), low: this.addGeometry(low), radius: c.length() + low.boundingSphere!.radius, centre: [c.x, c.y, c.z] };
  }

  get full(): boolean { return this.bodies.length >= this.capacity; }

  addBody(shape: Shape, matrix: Matrix4, opts: { fixed?: boolean; castShadow?: boolean } = {}): Body {
    if (this.bodies.length >= this.capacity) throw new Error('BodyPool is full');
    const body: Body = { shape, matrix, fixed: opts.fixed ?? false, rests: true, visible: true, castShadow: opts.castShadow ?? true, slot: this.bodies.length, wet: new Float32Array(8) };
    this.bodies.push(body);
    if (body.fixed) this.fixedVersion++;
    return body;
  }

  /** Uploads geometry once and all transforms every frame. */
  flush(): void {
    if (!this.uploaded) {
      this.vertices?.destroy();
      this.indices?.destroy();
      const v = new Float32Array(this.vtx.length ? this.vtx : [0, 0, 0]);
      const i = new Uint32Array(this.idx.length ? this.idx : [0, 0, 0]);
      this.vertices = this.device.createBuffer({ label: 'bodies.vertices', size: v.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      this.indices = this.device.createBuffer({ label: 'bodies.indices', size: i.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
      this.device.queue.writeBuffer(this.vertices, 0, v);
      this.device.queue.writeBuffer(this.indices, 0, i);
      this.uploaded = true;
    }
    if (!this.bodies.length) return;
    for (const b of this.bodies) this.data.set(b.matrix.elements, b.slot * 16);
    this.device.queue.writeBuffer(this.matrices, 0, this.data, 0, this.bodies.length * 16);
  }

  bindGeometry(pass: GPURenderPassEncoder): void {
    pass.setVertexBuffer(0, this.vertices);
    pass.setIndexBuffer(this.indices, 'uint32');
  }

  static draw(pass: GPURenderPassEncoder, r: ShapeRange, slot: number): void {
    pass.drawIndexed(r.indexCount, 1, r.firstIndex, r.baseVertex, slot);
  }

  static readonly vertexLayout: GPUVertexBufferLayout = { arrayStride: STRIDE, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] };
}
