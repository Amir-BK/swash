/** CDLOD ground and sea: one small grid, a vec4 per patch that changes every frame, everything else in WGSL. */
import { Box3, BufferAttribute, Frustum, InstancedBufferAttribute, InstancedBufferGeometry, Matrix4, Mesh, NodeMaterial, Vector3, type Node, type PerspectiveCamera } from 'three/webgpu';
import { attribute, cameraProjectionMatrix, cameraViewMatrix, float } from 'three/tsl';
import { fragCoord, result, shader, type Tsl } from './bridge.ts';
import type { FrameData } from './frame.ts';
import { LabSurface, surfaceMaterial } from './surface.ts';
import sandCode from './sand.wgsl?raw';

const QUADS = 32;

export const PatchVertex: Node = result('PatchVertex', { clip: 'vec4', world: 'vec3', now: 'vec3', before: 'vec3' });
export const PATCH_VARYINGS = { world: 'vec3', now: 'vec3', before: 'vec3' };

/** Grid position of a vertex after morphing towards the next coarser level. Shared by sand and water. */
export const PATCH_WGSL = /* wgsl */`
fn patch_place(grid: vec2f, rect: vec4f) -> vec2f {
  let p = rect.xy + grid * rect.z;
  let eye = F.value[0].eye;
  let d = length(vec3f(p.x - eye.x, eye.y, p.y - eye.z));
  let k = clamp((d / rect.w - 0.7) / 0.3, 0.0, 1.0);      // rect.w: distance at which this level ends
  let odd = fract(grid * ${QUADS / 2}.0) * 2.0;            // 1 on vertices the coarser level does not have
  return p - odd * k * rect.z / ${QUADS}.0;
}`;

export class PatchGrid {
  readonly geometry = new InstancedBufferGeometry();
  private readonly patches: InstancedBufferAttribute;
  private readonly box = new Box3();
  private readonly frustum = new Frustum();
  private readonly eye = new Vector3();
  private count = 0;

  /** `finest`: edge of the smallest patch in metres, `range`: distance up to which it is used (>= 3 x finest). */
  constructor(private readonly levels: number, private readonly finest = 1.6, private readonly range = 5, private readonly capacity = 1500) {
    const n = QUADS + 1;
    const grid = new Float32Array(n * n * 3);
    for (let j = 0, o = 0; j < n; j++) for (let i = 0; i < n; i++) { grid[o++] = i / QUADS; grid[o++] = 0; grid[o++] = j / QUADS; }
    const index: number[] = [];
    for (let j = 0; j < QUADS; j++) for (let i = 0; i < QUADS; i++) { const a = j * n + i; index.push(a, a + n, a + 1, a + 1, a + n, a + n + 1); }
    this.geometry.setIndex(new BufferAttribute(new Uint16Array(index), 1));
    this.geometry.setAttribute('position', new BufferAttribute(grid, 3));
    // No DynamicDrawUsage: it would upload the whole array again in every pass of the frame.
    this.patches = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
    this.geometry.setAttribute('aPatch', this.patches);
  }

  select(camera: PerspectiveCamera): number {
    this.eye.setFromMatrixPosition(camera.matrixWorld);
    const m = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(m, camera.coordinateSystem, camera.reversedDepth);
    this.count = 0;
    const top = this.levels - 1, size = this.finest * 2 ** top;
    for (const x of [-size, 0]) for (const z of [-size, 0]) this.visit(x, z, size, top);
    this.geometry.instanceCount = this.count;
    this.patches.clearUpdateRanges();
    this.patches.addUpdateRange(0, this.count * 4);
    this.patches.needsUpdate = true;
    return this.count;
  }

  private visit(x: number, z: number, size: number, level: number): void {
    this.box.min.set(x, -12, z);
    this.box.max.set(x + size, 5, z + size);
    if (!this.frustum.intersectsBox(this.box)) return;
    const dx = Math.max(x - this.eye.x, 0, this.eye.x - x - size), dz = Math.max(z - this.eye.z, 0, this.eye.z - z - size);
    if (level > 0 && Math.hypot(dx, dz, this.eye.y) < this.range * 2 ** (level - 1)) {
      const h = size / 2;
      for (const a of [0, h]) for (const b of [0, h]) this.visit(x + a, z + b, h, level - 1);
    } else if (this.count < this.capacity) {
      (this.patches.array as Float32Array).set([x, z, size, this.range * 2 ** level], this.count++ * 4);
    }
  }
}

/** Arguments every patch vertex function takes. three's camera matrices make it work for shadow passes too. */
export const patchInputs = (): Record<string, Tsl> => ({
  grid: (attribute('position', 'vec3') as Tsl).xz, rect: attribute('aPatch', 'vec4'), camera: (cameraProjectionMatrix as Tsl).mul(cameraViewMatrix),
});

export class Terrain {
  readonly mesh: Mesh;
  /** Same patches, depth only, for the shadow passes. */
  readonly caster: Mesh;

  /** `lit`: frame data, shading library and shadow map, see main.ts. */
  constructor(grid: PatchGrid, frame: FrameData, sandHeight: Node, lit: Node[]) {
    const place = shader(/* wgsl */`
fn lab_sand_vertex(grid: vec2f, rect: vec4f, camera: mat4x4f, sink: f32) -> PatchVertex {
  let f = F.value[0];
  let xz = patch_place(grid, rect);
  let world = vec3f(xz.x, textureSampleLevel(sandHeight, sandHeight_sampler, xz / 72.0 + 0.5, 0.0).x - sink, xz.y);
  var o: PatchVertex;
  o.clip = camera * vec4f(world, 1.0);
  o.world = world;
  o.now = (f.stableViewProj * vec4f(world, 1.0)).xyw;
  o.before = (f.previousViewProj * vec4f(world, 1.0)).xyw;
  return o;
}
${PATCH_WGSL}`, [PatchVertex, frame.uses, sandHeight]);
    const shade = shader(sandCode, [LabSurface, lit, sandHeight]);

    this.mesh = new Mesh(grid.geometry, surfaceMaterial({
      name: 'sand', varyings: PATCH_VARYINGS,
      vertex: () => place({ ...patchInputs(), sink: float(0) }),
      fragment: (v) => shade({ world: v.world, now: v.now, before: v.before, px: fragCoord }),
    }));
    const depthOnly = surfaceMaterial({ name: 'sand.caster', varyings: {}, vertex: () => place({ ...patchInputs(), sink: float(0.03) }) });
    (depthOnly as NodeMaterial & { allowOverride: boolean }).allowOverride = false; // overrideMaterial knows nothing of our vertexNode
    this.caster = new Mesh(grid.geometry, depthOnly);
    for (const m of [this.mesh, this.caster]) m.frustumCulled = false;
  }
}
