/** Materials of the scene: thin three.js shells around the WGSL shading. */
import { BufferAttribute, BufferGeometry, DoubleSide, Mesh, NodeMaterial, type Texture } from 'three/webgpu';
import { attribute, cameraProjectionMatrix, cameraViewMatrix, faceDirection, outputStruct, sampler, texture, varying, vec4 } from 'three/tsl';
import { WORLD_WGSL } from '../../app/contracts.ts';
import { SEA_WGSL } from '../../ocean/seaSample.ts';
import noiseCode from '../../shaders/noise.wgsl?raw';
import foamCode from '../../shaders/foam.wgsl?raw';
import grainCode from '../../shaders/sand.wgsl?raw';
import skyCode from '../../shaders/sky.wgsl?raw';
import sandSampleCode from '../../sim/sand/sample.wgsl?raw';
import { Caustics } from '../Caustics.ts';
import commonCode from '../common.wgsl?raw';
import type { Frame } from '../Frame.ts';
import type { Patches } from '../Patches.ts';
import landingCode from '../spray/landing-sample.wgsl?raw';
import { SunShadow } from '../SunShadow.ts';
import underOptics from '../underwater/optics.wgsl?raw';
import underSurface from '../underwater/surface.wgsl?raw';
import { fragCoord, shader, split } from '../wgsl.ts';
import type { Scene } from '../../world/scenes/types.ts';
import sandCode from './sand.wgsl?raw';
import solidCode from './solid.wgsl?raw';
import waterCode from './water.wgsl?raw';

export interface SurfaceTextures {
  surface: Texture; slope: Texture; flow: Texture; foam: Texture; drift: Texture;
  rollers: Texture;
  /** Stones that water ran over from above, see WaterTextures.damp. */
  damp: Texture;
  sandHeight: Texture; sandState: Texture;
  caustics: Texture; shadow: Texture; occlusion: Texture;
  /** The opaque pass that the water refracts and mirrors. It reaches beyond the picture, see frame_guard(). */
  scene: Texture; sceneDepth: Texture;
  /** Wind waves: displacement and slope arrays, see src/ocean/WindWaves.ts. */
  oceanMove: Texture; oceanSlope: Texture;
  /** Sky radiance, its blurred map for reflections, parameters and cloud pattern, see src/render/sky/. */
  skyView: Texture; skyMap: Texture; skyData: Texture; cirrus: Texture;
  /** Look of the sand from grains to ripples, see src/render/sand/. */
  sandMaps: { grainColor: Texture; grainShape: Texture; detailColor: Texture; detailShape: Texture; noiseMap: Texture; rippleMap: Texture };
  /** Look of the foam from lace to single bubbles, see src/render/foam/. */
  foamMaps: { lace: Texture; raft: Texture; dome: Texture; response: Texture };
  /** Where spray came down: rings and foam on the water, wet specks on the sand. Spray.landing, window in frame_landing(). */
  landing: Texture;
  /** Fine relief of the sand around the visitor, Sand.detail.texture: r32float with mips, repeating; window in frame_sandWindow(). */
  sandDetail: Texture;
  /** The ground beyond the square baked at load, see render/FarMap.ts. */
  farGround: Texture;
  /** The same map without a filter, read with textureLoad where no sampler is left for it (the water's mirror). */
  farPoint: Texture;
  /** The tops of the plants on the far map's square, FarMap.canopy, read with textureLoad. */
  farCanopy: Texture;
  /** Any linear clamped texture; its sampler serves every fetch. */
  linear: Texture;
}

type Matrix = { element(i: number): never };

/** `fragment` returns a matrix: column 0 is the colour, column 1 the motion of the surface in metres per frame. */
function material(position: never, fragment: never): NodeMaterial {
  const m = new NodeMaterial();
  m.vertexNode = cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(position, 1)) as never;
  const out = fragment as Matrix;
  m.fragmentNode = outputStruct(out.element(0), out.element(1)) as never;
  return m;
}

export class Surfaces {
  /** Every texture node in use, so ping-pong pairs can be swapped in one place. */
  readonly nodes: { value: Texture }[] = [];
  private readonly bound = new Map<Texture, never>();
  /** The WGSL libraries of every surface material; other modules' materials build on them too (world/life). */
  readonly base: string[];
  private readonly smp: never;

  /** `scene`: the place, whose ground and shelter the materials draw beyond the simulated square. */
  constructor(private readonly frame: Frame, private readonly patches: Patches, private readonly t: SurfaceTextures, private readonly oceanCode: string, scene: Scene) {
    this.base = [WORLD_WGSL, skyCode, commonCode, SEA_WGSL, noiseCode, scene.terrain, scene.shelter, grainCode, foamCode, Caustics.wgsl, SunShadow.wgsl, patches.wgsl, landingCode, sandSampleCode, split(sandCode, 'sand_fragment').rest];
    this.smp = sampler(this.tex(t.linear)) as never;
  }

  /** One node per texture, shared by all materials. */
  tex(x: Texture): never {
    const known = this.bound.get(x);
    if (known) return known;
    const node = texture(x);
    this.bound.set(x, node as never);
    this.nodes.push(node as never);
    return node as never;
  }

  /** Depth of the opaque picture, for what is drawn after the water but must hide behind solid things (world/camp). */
  get opaqueDepth(): never { return this.tex(this.t.sceneDepth); }

  /**
   * What clear water drawn with the water needs to show what lies behind it and above it (render/Orb.ts): the opaque
   * picture and its depth, the sky's map for reflections, the sun's shadow map and the shared linear sampler.
   */
  get seeThrough(): { scene: never; sceneDepth: never; skyMap: never; shadowMap: never; smp: never } {
    const { t } = this;
    return { scene: this.tex(t.scene), sceneDepth: this.tex(t.sceneDepth), skyMap: this.tex(t.skyMap), shadowMap: this.tex(t.shadow), smp: this.smp };
  }

  sand(geometry: BufferGeometry): Mesh {
    const { frame, t, smp, base } = this;
    const heights = this.tex(t.sandHeight);
    // The fine relief repeats and is filtered between its mips: its own sampler.
    const detail = this.tex(t.sandDetail);
    const detailSmp = sampler(detail);
    // Prints and rims as deep as the mesh can carry them; the finer parts are left to the normal.
    const far = this.tex(t.farGround);
    const position = varying(shader(`fn sand_vertex(heights: texture_2d<f32>, far: texture_2d<f32>, detail: texture_2d<f32>, smp: sampler, detailSmp: sampler, grid: vec3<f32>, rect: vec4<f32>) -> vec3<f32> {
  let eye = frame_eye().xyz;
  let xz = patch_position(grid.xz, rect, eye);
  let y = bed_shape(heights, far, smp, xz) + bed_relief(detail, detailSmp, xz, patch_spacing(grid.xz, rect, eye));
  return vec3f(xz.x, y, xz.y);
}`, base)({ frame, heights, far, detail, smp, detailSmp, grid: attribute('position', 'vec3'), rect: attribute('patchRect', 'vec4') }), 'vSand') as never;
    const maps = Object.fromEntries(Object.entries(t.sandMaps).map(([name, map]) => [name, this.tex(map)])) as Record<keyof SurfaceTextures['sandMaps'], never>;
    const mesh = new Mesh(geometry, material(position, shader(split(sandCode, 'sand_fragment').fn, base)({
      frame, heights, states: this.tex(t.sandState), detail, surf: this.tex(t.surface), foam: this.tex(t.foam), caustics: this.tex(t.caustics),
      shadowMap: this.tex(t.shadow), occlusion: this.tex(t.occlusion), skyMap: this.tex(t.skyMap), landing: this.tex(t.landing), ...maps, far, smp, sandSmp: sampler(maps.grainColor), detailSmp,
      p: position, pixel: fragCoord,
    })));
    mesh.frustumCulled = false;
    return mesh;
  }

  water(geometry: BufferGeometry): Mesh {
    const { frame, t, smp } = this;
    const grid = attribute('position', 'vec3');
    const rect = attribute('patchRect', 'vec4');
    const vert = split(waterCode, 'water_vertex');
    const frag = split(vert.rest, 'water_fragment');
    const roll = split(frag.rest, 'water_carrier');
    // The underside of the surface, for the view from below: src/render/underwater/surface.wgsl.
    const libs = [...this.base, this.oceanCode, underOptics, underSurface, roll.rest];
    const heights = this.tex(t.sandHeight);
    const surf = this.tex(t.surface);
    const oceanMove = this.tex(t.oceanMove);
    const oceanSlope = this.tex(t.oceanSlope);
    const flat = varying(shader('fn water_flat(grid: vec3<f32>, rect: vec4<f32>) -> vec2<f32> { return patch_position(grid.xz, rect, frame_eye().xyz); }', libs)({ frame, grid, rect }), 'vFlat');
    // The ground beyond the square under the water, read from the far map at the vertices: the fragment
    // stage has no sampler left for it (16 at most).
    const farMap = this.tex(t.farGround);
    const farY = varying(shader(`fn water_ground(farMap: texture_2d<f32>, smp: sampler, grid: vec3<f32>, rect: vec4<f32>) -> f32 {
  let xz = patch_position(grid.xz, rect, frame_eye().xyz);
  // Well inside, where no triangle reaches the rim, it is not wanted.
  if (max(abs(xz.x), abs(xz.y)) < 0.5 * DOMAIN_SIZE - 8.0) { return 0.0; }
  return bed_farAt(farMap, smp, xz);
}`, libs)({ frame, farMap, smp, grid, rect }), 'vFarY');
    const foamTex = this.tex(t.foam);
    const drift = this.tex(t.drift);
    const slopes = this.tex(t.slope);
    // Interpolate the velocity from the coarse front map. The strength
    // still comes from the full-resolution slopes at each pixel.
    const carrier = varying(shader(roll.fn, libs)({ frame, rollers: this.tex(t.rollers), smp, grid, rect }), 'vCarrier');
    const maps = Object.fromEntries(Object.entries(t.foamMaps).map(([name, map]) => [name, this.tex(map)])) as Record<keyof SurfaceTextures['foamMaps'], never>;
    const foamSmp = sampler(maps.lace);
    const position = varying(shader(vert.fn, libs)({ frame, surf, slopes, heights, farMap, foamTex, drift, lace: maps.lace, oceanMove, oceanSmp: sampler(oceanMove), foamSmp, smp, grid, rect, carrier }), 'vWater') as never;
    const m = material(position, shader(frag.fn, libs)({
      frame, surf, slopes, heights, foamTex, drift, ...maps, foamSmp, carrier,
      scene: this.tex(t.scene), sceneDepth: this.tex(t.sceneDepth), flow: this.tex(t.flow), oceanSlope, oceanSmp: sampler(oceanSlope),
      shadowMap: this.tex(t.shadow), occlusion: this.tex(t.occlusion), skyMap: this.tex(t.skyMap), landing: this.tex(t.landing), farPoint: this.tex(t.farPoint), canopy: this.tex(t.farCanopy), smp, p: position, flat_xz: flat, far_y: farY, pixel: fragCoord,
      // For the underside.
      caustics: this.tex(t.caustics), face: faceDirection,
    }));
    m.side = DoubleSide;
    const mesh = new Mesh(geometry, m);
    mesh.frustumCulled = false;
    return mesh;
  }

  sky(): Mesh {
    const m = new NodeMaterial();
    // Reversed depth: zero is infinitely far away, so the sky only fills what is left.
    m.vertexNode = vec4(attribute('position', 'vec3').xy, 0, 1) as never;
    m.depthWrite = false;
    const { t } = this;
    const cirrus = this.tex(t.cirrus);
    const out = shader(`fn sky_fragment(view: texture_2d<f32>, cirrus: texture_2d<f32>, data: texture_2d<f32>, smp: sampler, cirrusSmp: sampler, pixel: vec4<f32>) -> mat4x4<f32> {
  // Drawn with the opaque pass, over the band around the picture as well.
  let far = world_position(frame_invViewProj(), (pixel.xy - frame_guard().xy) / frame_view().xy, 1e-6);
  let d = normalize(far - frame_eye().xyz);
  let angle = 2.0 * frame_view().z / frame_view().y;
  let c = sky_background(view, cirrus, data, smp, cirrusSmp, d, angle) + sky_sun(cirrus, data, cirrusSmp, d, angle);
  return mat4x4f(vec4f(c, 0.0), vec4f(0.0), vec4f(0.0), vec4f(0.0));
}`, this.base)({ frame: this.frame, view: this.tex(t.skyView), cirrus, data: this.tex(t.skyData), smp: this.smp, cirrusSmp: sampler(cirrus), pixel: fragCoord }) as Matrix;
    m.fragmentNode = outputStruct(out.element(0), out.element(1)) as never;
    const mesh = new Mesh(fullscreenTriangle(), m);
    mesh.frustumCulled = false;
    mesh.renderOrder = 100;
    return mesh;
  }

  /**
   * Material for instanced solids (see Solids.ts). `surface` is WGSL:
   *   fn name(<own parameters>, local: vec3<f32>, p: vec3<f32>, n: vec3<f32>, data: vec4<f32>, wet: f32, pixel: vec4<f32>) -> Solid
   * and describes the look; lighting, wetness, motion and shadows are added here. Its call may pass on heights, surf,
   * foam, damp, plane, carried and smp of the surrounding function (plane, carried: the water the body carries, see Body.wet).
   */
  solid(surface: { name: string; code: string; params: string; args: Record<string, unknown>; call: string; includes?: string[] }): NodeMaterial {
    const { frame, t, smp } = this;
    const libs = [...this.base, solidCode, ...(surface.includes ?? []), surface.code];
    const at = { local: attribute('position', 'vec3'), normal: attribute('normal', 'vec3') };
    const row = (name: string) => attribute(name, 'vec4');
    const now = { r0: row('iRow0'), r1: row('iRow1'), r2: row('iRow2') };
    const last = { r0: row('iLast0'), r1: row('iLast1'), r2: row('iLast2') };
    const place = 'fn solid_place(local: vec3<f32>, r0: vec4<f32>, r1: vec4<f32>, r2: vec4<f32>) -> vec3<f32> { let q = vec4f(local, 1.0); return vec3f(dot(r0, q), dot(r1, q), dot(r2, q)); }';
    const turn = 'fn solid_turn(normal: vec3<f32>, r0: vec4<f32>, r1: vec4<f32>, r2: vec4<f32>) -> vec3<f32> { return vec3f(dot(r0.xyz, normal), dot(r1.xyz, normal), dot(r2.xyz, normal)); }';
    const position = varying(shader(place, libs)({ frame, local: at.local, ...now }), 'vSolid') as never;
    const before = varying(shader(place.replace('solid_place', 'solid_place_last'), libs)({ frame, local: at.local, ...last }), 'vSolidLast');
    const normal = varying(shader(turn, libs)({ frame, normal: at.normal, ...now }), 'vSolidNormal');
    const fragment = shader(`fn solid_fragment(${surface.params}heights: texture_2d<f32>, surf: texture_2d<f32>, foam: texture_2d<f32>, damp: texture_2d<f32>, caustics: texture_2d<f32>, shadowMap: texture_depth_2d_array, occlusion: texture_2d<f32>, skyMap: texture_2d<f32>, smp: sampler,
    plane: vec4<f32>, carried: vec4<f32>, local: vec3<f32>, p: vec3<f32>, before: vec3<f32>, normal: vec3<f32>, data: vec4<f32>, pixel: vec4<f32>) -> mat4x4<f32> {
  let n = normalize(normal);
  let wet = solid_wetness(foam, smp, p, n);
  let s = ${surface.name}(${surface.call}local, p, n, data, wet, pixel);
  let noise = interleaved_noise(pixel.xy, frame_grid().w);
  let c = solid_light(heights, surf, foam, caustics, shadowMap, occlusion, skyMap, smp, s, p, n, noise);
  return mat4x4f(vec4f(c, 0.0), vec4f(p - before, 1.0), vec4f(0.0), vec4f(0.0));
}`, libs)({
      frame, ...surface.args, heights: this.tex(t.sandHeight), surf: this.tex(t.surface), foam: this.tex(t.foam), damp: this.tex(t.damp), caustics: this.tex(t.caustics), shadowMap: this.tex(t.shadow), occlusion: this.tex(t.occlusion), skyMap: this.tex(t.skyMap), smp,
      plane: varying(row('iPlane'), 'vPlane'), carried: varying(row('iWet'), 'vWet'),
      local: varying(at.local, 'vLocal'), p: position, before, normal, data: varying(row('iData'), 'vData'), pixel: fragCoord,
    });
    return material(position, fragment);
  }
}

function fullscreenTriangle(): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  return g;
}
