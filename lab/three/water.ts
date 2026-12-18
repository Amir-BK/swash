/** Sea surface on the patches of the terrain, drawn on top of the opaque picture and reading a snapshot of it. */
import { Mesh, NodeMaterial, QuadMesh, type Node, type RenderTarget, type WebGPURenderer } from 'three/webgpu';
import { outputStruct } from 'three/tsl';
import { fragCoord, named, result, shader } from './bridge.ts';
import type { FrameData } from './frame.ts';
import { LabSurface, surfaceMaterial } from './surface.ts';
import { patchInputs, PatchGrid, PATCH_VARYINGS, PATCH_WGSL, PatchVertex } from './terrain.ts';
import waterCode from './water.wgsl?raw';

export interface WaterInputs { waves: Node; wavesBefore: Node; ripples: Node; ripplesBefore: Node; snapshot: Node[] }

export function createWater(grid: PatchGrid, frame: FrameData, lit: Node[], t: WaterInputs): Mesh {
  // Displaced geometry knows its own past: the same vertex is evaluated with the textures of the last frame.
  const place = shader(/* wgsl */`
fn lab_water_vertex(grid: vec2f, rect: vec4f, camera: mat4x4f) -> PatchVertex {
  let f = F.value[0];
  let xz = patch_place(grid, rect);
  let level = max(log2(rect.z / 32.0 / (23.0 / 512.0)), 0.0);
  let uv = xz / 72.0 + 0.5;
  let inside = step(max(abs(xz.x), abs(xz.y)), 35.5);
  let fade = smoothstep(400.0, 60.0, rect.z);
  let now = fade * textureSampleLevel(waves, waves_sampler, xz / 23.0, 0, level).x + inside * textureSampleLevel(ripples, ripples_sampler, uv, 0.0).x;
  let then = fade * textureSampleLevel(wavesBefore, wavesBefore_sampler, xz / 23.0, 0, level).x + inside * textureSampleLevel(ripplesBefore, ripplesBefore_sampler, uv, 0.0).x;
  var o: PatchVertex;
  o.world = vec3f(xz.x, now, xz.y);
  o.clip = camera * vec4f(o.world, 1.0);
  o.now = (f.stableViewProj * vec4f(o.world, 1.0)).xyw;
  o.before = (f.previousViewProj * vec4f(xz.x, then, xz.y, 1.0)).xyw;
  return o;
}
${PATCH_WGSL}`, [PatchVertex, frame.uses, t.waves, t.wavesBefore, t.ripples, t.ripplesBefore]);
  const shade = shader(waterCode, [LabSurface, lit, t.waves, t.ripples, t.snapshot]);
  const mesh = new Mesh(grid.geometry, surfaceMaterial({
    name: 'water', varyings: PATCH_VARYINGS,
    vertex: () => place(patchInputs()),
    fragment: (v) => shade({ ...v, px: fragCoord }),
  }));
  mesh.frustumCulled = false;
  return mesh;
}

/**
 * One fullscreen pass copies the opaque colour and turns depth into distance along the view axis. At 1440p this
 * costs no more than copyTextureToTexture for the colour alone, and the scene target keeps its depth untouched.
 */
export class Snapshot {
  private readonly quad: QuadMesh;

  constructor(frame: FrameData, scene: RenderTarget, readonly target: RenderTarget) {
    const Copy = result('SnapshotOut', { colour: 'vec4', distance: 'vec4' });
    const copy = shader(/* wgsl */`
fn lab_snapshot(px: vec4f) -> SnapshotOut {
  let p = vec2i(px.xy);
  let k = F.value[0].linearDepth;
  var o: SnapshotOut;
  o.colour = textureLoad(sceneColour, p, 0);
  o.distance = vec4f(k.x / (textureLoad(sceneDepth, p, 0) + k.y), 0.0, 0.0, 1.0);
  return o;
}`, [Copy, frame.uses, named('sceneColour', scene.textures[0]), named('sceneDepth', scene.depthTexture!)]);
    const out = copy({ px: fragCoord }).toVar();
    const m = new NodeMaterial();
    m.name = 'snapshot';
    m.fragmentNode = outputStruct(out.get('colour'), out.get('distance')) as never;
    m.depthTest = false;
    m.depthWrite = false;
    this.quad = new QuadMesh(m);
  }

  render(renderer: WebGPURenderer): void {
    renderer.setRenderTarget(this.target);
    this.quad.render(renderer);
  }
}
