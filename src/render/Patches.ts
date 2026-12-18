/**
 * Continuous distance-dependent level of detail (after Strugar's CDLOD).
 * Sand and water draw the very same patches, so both surfaces are linear over
 * identical triangles and a water film can never z-fight with the sand below.
 *
 * Every instance is one square patch: vec4(originX, originZ, size, level).
 * Vertices on the finer side of a level seam are fully morphed by construction
 * (see `select`), which closes all cracks without stitching.
 */
import { Box3, DynamicDrawUsage, Frustum, InstancedBufferAttribute, InstancedBufferGeometry, BufferAttribute, Matrix4, Vector3, WebGPUCoordinateSystem, type Camera } from 'three/webgpu';

export interface PatchOptions {
  /** Quads per patch edge, must be a multiple of 4. */
  resolution: number;
  /** Edge length of the finest patch in metres. */
  baseSize: number;
  /** Distance up to which the finest level is used. */
  baseRange: number;
  levels: number;
  maxPatches?: number;
  /** Highest ground in metres, for culling: land and the tops of trees stay in the picture. Default 6. */
  top?: number;
}

/** A view onto the shared grid, optionally limited to a radius around the origin. */
export interface PatchSet {
  geometry: InstancedBufferGeometry;
  attribute: InstancedBufferAttribute;
  limit: number;
  count: number;
}

export class Patches {
  readonly spacing: number;
  private readonly index: BufferAttribute;
  private readonly grid: BufferAttribute;
  private readonly sets: PatchSet[] = [];
  private readonly frustum = new Frustum();
  private readonly matrix = new Matrix4();
  private readonly box = new Box3();
  private readonly cam = new Vector3();
  private readonly max: number;

  constructor(readonly options: PatchOptions) {
    const n = options.resolution;
    if (options.baseRange / options.baseSize < 2.9) throw new Error('baseRange must be at least 2.9 x baseSize, otherwise levels may jump by two');
    this.spacing = options.baseSize / n;
    this.max = options.maxPatches ?? 1600;
    const g = new Float32Array((n + 1) * (n + 1) * 3);
    for (let j = 0, o = 0; j <= n; j++) for (let i = 0; i <= n; i++) { g[o++] = i / n; g[o++] = 0; g[o++] = j / n; }
    const idx = new Uint32Array(n * n * 6);
    for (let j = 0, o = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
      // Alternate the diagonal so ridges do not lean to one side.
      if ((i + j) & 1) { idx[o++] = a; idx[o++] = c; idx[o++] = b; idx[o++] = b; idx[o++] = c; idx[o++] = d; }
      else { idx[o++] = a; idx[o++] = c; idx[o++] = d; idx[o++] = a; idx[o++] = d; idx[o++] = b; }
    }
    this.grid = new BufferAttribute(g, 3);
    this.index = new BufferAttribute(idx, 1);
  }

  createSet(limit = Infinity): PatchSet {
    const geometry = new InstancedBufferGeometry();
    geometry.setIndex(this.index);
    geometry.setAttribute('position', this.grid);
    const attribute = new InstancedBufferAttribute(new Float32Array(this.max * 4), 4);
    attribute.setUsage(DynamicDrawUsage);
    geometry.setAttribute('patchRect', attribute);
    geometry.instanceCount = 0;
    const set: PatchSet = { geometry, attribute, limit, count: 0 };
    this.sets.push(set);
    return set;
  }

  /** Choose patches for this camera. Distances treat the ground as the plane y = 0. */
  update(camera: Camera, reversedDepth: boolean): void {
    camera.updateMatrixWorld();
    this.cam.setFromMatrixPosition(camera.matrixWorld);
    this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.matrix, WebGPUCoordinateSystem, reversedDepth);
    for (const s of this.sets) s.count = 0;
    const top = this.options.levels - 1;
    const size = this.options.baseSize * 2 ** top;
    for (const x of [-size, 0]) for (const z of [-size, 0]) this.select(x, z, size, top);
    for (const s of this.sets) {
      s.geometry.instanceCount = s.count;
      s.attribute.clearUpdateRanges();
      s.attribute.addUpdateRange(0, s.count * 4);
      s.attribute.needsUpdate = true;
    }
  }

  private select(x: number, z: number, size: number, level: number): void {
    const dx = Math.max(x - this.cam.x, 0, this.cam.x - (x + size));
    const dz = Math.max(z - this.cam.z, 0, this.cam.z - (z + size));
    this.box.min.set(x, size > 400 ? -2 : -14, z);
    this.box.max.set(x + size, this.options.top ?? 6, z + size);
    if (!this.frustum.intersectsBox(this.box)) return;
    const dist = Math.hypot(dx, dz, this.cam.y);
    if (level > 0 && dist < this.options.baseRange * 2 ** (level - 1)) {
      const h = size / 2;
      this.select(x, z, h, level - 1);
      this.select(x + h, z, h, level - 1);
      this.select(x, z + h, h, level - 1);
      this.select(x + h, z + h, h, level - 1);
      return;
    }
    const reach = Math.hypot(Math.max(x, 0, -(x + size)), Math.max(z, 0, -(z + size)));
    for (const s of this.sets) {
      if (reach > s.limit || s.count >= this.max) continue;
      const o = s.count++ * 4;
      const a = s.attribute.array as Float32Array;
      a[o] = x; a[o + 1] = z; a[o + 2] = size; a[o + 3] = level;
    }
  }

  /** WGSL: fn patch_position(grid: vec2f, rect: vec4f, eye: vec3f) -> vec2f, the morphed world xz. */
  get wgsl(): string {
    const { resolution, baseRange } = this.options;
    return /* wgsl */ `
fn patch_position(grid: vec2f, rect: vec4f, eye: vec3f) -> vec2f {
  let n = ${resolution}.0;
  let step = rect.z / n;
  let p = rect.xy + grid * rect.z;
  let d = length(vec3f(p.x - eye.x, eye.y, p.y - eye.z));
  let range = ${baseRange.toFixed(4)} * exp2(rect.w);
  // Two collapses cover a patch that reaches past the range of its own level.
  let k1 = clamp((d / range - 0.7) / 0.3, 0.0, 1.0);
  let k2 = clamp((d / (2.0 * range) - 0.7) / 0.3, 0.0, 1.0);
  let g = round(grid * n);
  let odd1 = g - 2.0 * floor(g * 0.5);
  let h = (g - odd1) * 0.5;
  let odd2 = (h - 2.0 * floor(h * 0.5)) * 2.0;
  return p - (odd1 * k1 + odd2 * k2 * k1) * step;
}
// Distance between neighbouring vertices after morphing, continuous across levels.
fn patch_spacing(grid: vec2f, rect: vec4f, eye: vec3f) -> f32 {
  let p = rect.xy + grid * rect.z;
  let d = length(vec3f(p.x - eye.x, eye.y, p.y - eye.z));
  let range = ${baseRange.toFixed(4)} * exp2(rect.w);
  let k1 = clamp((d / range - 0.7) / 0.3, 0.0, 1.0);
  let k2 = clamp((d / (2.0 * range) - 0.7) / 0.3, 0.0, 1.0);
  return rect.z / ${resolution}.0 * (1.0 + k1 + 2.0 * k1 * k2);
}`;
  }
}
