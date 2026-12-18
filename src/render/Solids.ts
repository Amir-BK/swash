/**
 * Visible side of all solid objects. Each asset draws its instances with one
 * call per level of detail; transforms of this and the previous frame travel
 * as instance attributes, so moving stones produce correct motion vectors.
 */
import { DynamicDrawUsage, Frustum, Group, InstancedBufferGeometry, InstancedInterleavedBuffer, InterleavedBufferAttribute, Matrix4, Mesh, Sphere, WebGPUCoordinateSystem, type BufferGeometry, type NodeMaterial, type PerspectiveCamera } from 'three/webgpu';
import type { Body } from './BodyPool.ts';

interface Level { mesh: Mesh<InstancedBufferGeometry, NodeMaterial>; data: InstancedInterleavedBuffer; count: number }

/**
 * Attributes per instance: rows of the affine world matrix, the same of the last frame, four free values, and the water
 * the body carries: its plane (normal, offset) and, in x of the last, how wet it is (Body.wet).
 */
const INSTANCE_ATTRIBUTES = ['iRow0', 'iRow1', 'iRow2', 'iLast0', 'iLast1', 'iLast2', 'iData', 'iPlane', 'iWet'] as const;
const STRIDE = INSTANCE_ATTRIBUTES.length * 4;

export class SolidSet {
  readonly group = new Group();
  private readonly levels: Level[];
  private readonly items: { body: Body; data: [number, number, number, number]; last: Float32Array; fresh: boolean }[] = [];

  /** `shows`: whether an instance with this data is drawn by this set; all are when not given. */
  constructor(lods: BufferGeometry[], material: NodeMaterial, readonly radius: number, readonly capacity = 64, private readonly shows?: (data: readonly number[]) => boolean) {
    this.levels = lods.map((g) => {
      const geometry = new InstancedBufferGeometry();
      geometry.setIndex(g.getIndex());
      for (const [name, a] of Object.entries(g.attributes)) geometry.setAttribute(name, a);
      // One interleaved buffer: WebGPU allows only eight vertex buffers per pipeline.
      const data = new InstancedInterleavedBuffer(new Float32Array(capacity * STRIDE), STRIDE);
      data.setUsage(DynamicDrawUsage);
      INSTANCE_ATTRIBUTES.forEach((name, i) => geometry.setAttribute(name, new InterleavedBufferAttribute(data, 4, i * 4)));
      geometry.instanceCount = 0;
      const mesh = new Mesh(geometry, material);
      mesh.frustumCulled = false;
      this.group.add(mesh);
      return { mesh, data, count: 0 };
    });
  }

  get full(): boolean { return this.items.length >= this.capacity; }

  add(body: Body, data: [number, number, number, number]): void {
    if (this.items.length >= this.capacity) throw new Error('SolidSet is full');
    this.items.push({ body, data, last: new Float32Array(12), fresh: true });
  }

  /** Stops drawing `body`, which makes room for another. */
  remove(body: Body): void {
    const i = this.items.findIndex((it) => it.body === body);
    if (i >= 0) this.items.splice(i, 1);
  }

  /** `pixels`: height of the picture, decides how much detail a stone needs. */
  update(camera: PerspectiveCamera, frustum: Frustum, pixels: number): void {
    for (const l of this.levels) l.count = 0;
    const eye = camera.position;
    const focal = pixels / (2 * Math.tan((camera.fov * Math.PI) / 360));
    for (const it of this.items) {
      const e = it.body.matrix.elements;
      ROWS[0] = e[0]; ROWS[1] = e[4]; ROWS[2] = e[8]; ROWS[3] = e[12];
      ROWS[4] = e[1]; ROWS[5] = e[5]; ROWS[6] = e[9]; ROWS[7] = e[13];
      ROWS[8] = e[2]; ROWS[9] = e[6]; ROWS[10] = e[10]; ROWS[11] = e[14];
      if (it.fresh) { it.last.set(ROWS); it.fresh = false; }
      const scale = Math.hypot(e[0], e[1], e[2]);
      SPHERE.center.set(e[12], e[13], e[14]);
      SPHERE.radius = this.radius * scale;
      if (it.body.visible && (!this.shows || this.shows(it.data)) && frustum.intersectsSphere(SPHERE)) {
        const distance = Math.max(SPHERE.center.distanceTo(eye) - SPHERE.radius, 0.05);
        const size = (2 * SPHERE.radius * focal) / distance;
        const want = size > 420 ? 0 : size > 130 ? 1 : size > 36 ? 2 : 3;
        const level = this.levels[Math.min(want, this.levels.length - 1)];
        const o = level.count++ * STRIDE;
        level.data.array.set(ROWS, o);
        level.data.array.set(it.last, o + 12);
        level.data.array.set(it.data, o + 24);
        level.data.array.set(it.body.wet, o + 28);
      }
      it.last.set(ROWS);
    }
    for (const l of this.levels) {
      l.mesh.visible = l.count > 0;
      l.mesh.geometry.instanceCount = l.count;
      l.data.clearUpdateRanges();
      l.data.addUpdateRange(0, l.count * STRIDE);
      l.data.needsUpdate = true;
    }
  }
}

const SPHERE = new Sphere();
const ROWS = new Float32Array(12);

export class Solids {
  readonly group = new Group();
  readonly sets: SolidSet[] = [];
  private readonly frustum = new Frustum();
  private readonly matrix = new Matrix4();

  add(set: SolidSet): SolidSet { this.sets.push(set); this.group.add(set.group); return set; }

  update(camera: PerspectiveCamera, pixels: number): void {
    this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.matrix, WebGPUCoordinateSystem, true);
    for (const s of this.sets) s.update(camera, this.frustum, pixels);
  }
}
