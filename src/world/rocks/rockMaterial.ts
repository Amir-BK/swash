/** Connects rock.wgsl with three.js: once for the solid material of the scene, once for three's own materials. */
import { Vector3, Vector4, type Node } from 'three/webgpu';
import { attribute, cameraViewMatrix, modelWorldMatrix, normalWorldGeometry, positionLocal, positionWorld, sampler, texture, uniform, uv, varying, vec3, vec4, wgsl, wgslFn } from 'three/tsl';
import type { Surfaces } from '../../render/materials/surfaces.ts';
import type { RockLibrary } from './RockLibrary.ts';
import rockWgsl from './rock.wgsl?raw';
import type { Rock, SizeClass } from './types.ts';

export { rockWgsl };

/** The detail map shows granite crystals; shells and wood have their own structure in the maps. */
export const GRAIN: Record<SizeClass, number> = { large: 1, medium: 1, small: 0.8, pebble: 0.5, shell: 0.06, wood: 0.12 };

/** Average albedo of the dry beach, linear. Same value as sand_DRY in src/shaders/sand.wgsl. */
export const SAND_ALBEDO = new Vector3(0.47, 0.367, 0.26);

/** Edge of one cell of the grain noise in metres; the grains themselves come out 2..8 mm, finer in pebbles. */
const GRAIN_SIZE: Record<SizeClass, number> = { large: 0.008, medium: 0.007, small: 0.005, pebble: 0.003, shell: 0.003, wood: 0.003 };
/** How strongly grains gather in clusters, 0..1. */
const GRAIN_CLUSTER: Record<SizeClass, number> = { large: 0.8, medium: 0.7, small: 0.5, pebble: 0.3, shell: 0, wood: 0 };

const luminance = (c: readonly number[]): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/**
 * Factor on the colour of a scan so that it belongs to this beach. On a real granite beach the lit stone is about as warm
 * as the sand or a little warmer (red to blue 1.0..1.12 times that of the sand), so grey scans are warmed up to that.
 * Very dark scans are lifted to the albedo of real basalt. Brightness otherwise stays as scanned.
 */
export function rockTint(rock: Pick<Rock, 'meanAlbedo' | 'sizeClass'>): Vector3 {
  const [r, g, b] = rock.meanAlbedo;
  if (rock.sizeClass === 'shell' || rock.sizeClass === 'wood') return new Vector3(1, 1, 1);
  const y = luminance(rock.meanAlbedo);
  const sandWarmth = SAND_ALBEDO.x / SAND_ALBEDO.z;
  // Only light stones are granite; dark ones keep their own colour.
  const want = y > 0.2 ? Math.max(r / b, 1.03 * sandWarmth) : r / b;
  const k = Math.sqrt(want / (r / b));
  const tinted = [r * k, g, b / k];
  const lift = Math.max(1, 0.06 / y);
  const s = (y / luminance(tinted)) * lift;
  return new Vector3(k * s, s, s / k);
}

/** Dark and pale grain cover, grain size in metres and clustering, as rock_Point.grains wants them. */
export function rockGrains(rock: Pick<Rock, 'flecks' | 'sizeClass'>): Vector4 {
  const dark = Math.min(0.14, rock.flecks.dark * 1.25);
  const pale = Math.min(0.06, rock.flecks.pale * 1.25);
  return new Vector4(dark, pale, GRAIN_SIZE[rock.sizeClass], GRAIN_CLUSTER[rock.sizeClass]);
}

const TEXTURES = 'rockAlbedo: texture_2d<f32>, rockNormal: texture_2d<f32>, rockSurface: texture_2d<f32>, rockDetail: texture_2d<f32>, rockSmp: sampler, rockDetailSmp: sampler, ';

function textures(library: RockLibrary, rock: Rock): Record<string, unknown> {
  const albedo = texture(rock.maps.albedo);
  const detail = texture(library.detail);
  return {
    rockAlbedo: albedo, rockNormal: texture(rock.maps.normal), rockSurface: texture(rock.maps.surface), rockDetail: detail,
    rockSmp: sampler(albedo), rockDetailSmp: sampler(detail),
  };
}

/**
 * Description of a rock for `Surfaces.solid()`. Expects the instance attributes of SolidSet (rows of the world matrix
 * in iRow0..2) and reads from `iData`: x = random number per instance, w = strength of algae below the sea level.
 * Wetness comes from the line up to which the water climbed (foam.w) and the water next to the stone (surf), with an
 * edge in object space, so it stays on a stone that rolls; from water that ran over it from above (damp); and from
 * the water a loose stone carries out of the sea (`plane`, `carried`, Body.wet).
 */
export function rockSolid(library: RockLibrary, rock: Rock): Parameters<Surfaces['solid']>[0] {
  const row = (i: number): unknown => (varying(attribute(`iRow${i}`, 'vec4'), `vRockRow${i}`) as unknown as { setInterpolation(type: string, sampling?: string): unknown }).setInterpolation('flat', 'either');
  return {
    name: 'rock_solid',
    includes: [rockWgsl],
    params: `${TEXTURES}rockUv: vec2<f32>, rockRow0: vec4<f32>, rockRow1: vec4<f32>, rockRow2: vec4<f32>, rockGrain: f32, rockTint: vec3<f32>, rockGrains: vec4<f32>, `,
    args: {
      ...textures(library, rock),
      rockUv: varying(attribute('uv', 'vec2'), 'vRockUv'),
      rockRow0: row(0), rockRow1: row(1), rockRow2: row(2),
      rockGrain: GRAIN[rock.sizeClass],
      // Uniforms rather than literals, so that all stones of a class share one shader.
      rockTint: uniform(rockTint(rock)), rockGrains: uniform(rockGrains(rock)),
    },
    // heights, surf, foam and smp come from the surrounding function.
    call: 'rockAlbedo, rockNormal, rockSurface, rockDetail, rockSmp, rockDetailSmp, rockUv, mat3x3f(rockRow0.xyz, rockRow1.xyz, rockRow2.xyz), rockGrain, rockTint, rockGrains, heights, surf, foam, damp, plane, carried, smp, ',
    code: /* wgsl */`
fn rock_solid(albedoMap: texture_2d<f32>, normalMap: texture_2d<f32>, surfaceMap: texture_2d<f32>, detailMap: texture_2d<f32>, mapSmp: sampler, detailSmp: sampler,
    uv: vec2f, rows: mat3x3f, grain: f32, tint: vec3f, grains: vec4f, heights: texture_2d<f32>, surf: texture_2d<f32>, foam: texture_2d<f32>, damp: texture_2d<f32>, plane: vec4f, carried: vec4f, smp: sampler,
    local: vec3f, p: vec3f, n: vec3f, data: vec4f, wet: f32, pixel: vec4f) -> Solid {
  let scale = length(vec3f(rows[0].x, rows[1].x, rows[2].x));
  var P: rock_Point;
  P.uv = uv;
  P.local = local;
  P.world = p;
  P.normal = n;
  P.turn = transpose(rows) * (1.0 / scale);
  P.scale = scale;
  P.seed = data.x;
  P.grain = grain;
  P.footprint = 1.0;
  P.tint = tint;
  P.grains = grains;
  // Water is looked up a little outside of the stone, as solid_wetness() does.
  let beside = domain_uv(p.xz + n.xz * 0.12);
  let line = textureSampleLevel(foam, smp, beside, 0.0).w;
  let water = textureSampleLevel(surf, smp, beside, 0.0).xy;
  let band = rock_wet_band(p.y, line, water, local * scale) * domain_mask(p.xz);
  // Where water ran over the stone from above, right here rather than beside it.
  let poured = rock_wet_poured(textureSampleLevel(damp, smp, domain_uv(p.xz), 0.0).x, local * scale) * domain_mask(p.xz);
  // Water the stone took along out of the sea, see physics/wetting.ts.
  let took = rock_wet_carried(plane, carried.x, local * scale);
  var L: rock_Place;
  L.wet = max(max(band.x, poured.x), took.x);
  L.film = max(max(band.y, poured.y), took.y);
  L.ground = bed_height(heights, smp, p.xz + 0.01 * n.xz);
  L.dust = 1.0;
  L.sand = vec3f(${SAND_ALBEDO.toArray().join(', ')});
  L.algae = max(data.w, 0.0);
  L.waterline = frame_sunLight().w;
  // The sand stays damp low on the beach and where the water came up lately.
  L.damp = max(1.0 - smoothstep(0.15, 0.45, L.ground - L.waterline), smoothstep(-0.02, 0.04, line - L.ground));
  let look = rock_look(albedoMap, normalMap, surfaceMap, detailMap, mapSmp, detailSmp, P, L);
  var albedo = look.albedo;
  var roughness = look.roughness;
  if (data.w < 0.0) {
    // Wood in a fire (Placement.char, negative data.w): its +z end lies in the flames. Scorched brown first, then
    // charcoal broken into checks across and along the grain, grey ash on the burnt tip. data.z: length, metres.
    let m = local * scale;
    let along = m.z / max(data.z, 0.01) + 0.5 + 0.14 * (rock_noise(m * 13.0 + data.x * 17.0) - 0.5);
    let burnt = -data.w;
    let scorch = burnt * smoothstep(0.15, 0.4, along);
    let charred = burnt * smoothstep(0.32, 0.52, along);
    let ring = atan2(m.y, m.x);
    // Checks: blocks of uneven length across the grain, cracks along it that wander and break off.
    let across = abs(fract(m.z * (22.0 + 10.0 * rock_noise(m * 6.0)) + 1.4 * rock_noise(m * 31.0)) - 0.5);
    let lengthwise = abs(fract(ring * 2.2 + 1.1 * rock_noise(m * 17.0 + 3.0)) - 0.5) + 0.06 * (1.0 - rock_noise(m * 9.0 + 5.0));
    let checks = max(smoothstep(0.43, 0.48, across), smoothstep(0.44, 0.49, lengthwise)) * smoothstep(0.25, 0.55, rock_noise(m * 12.0 + 7.0));
    let coal = mix(vec3f(0.014, 0.013, 0.012), vec3f(0.045, 0.041, 0.037), rock_noise(m * 55.0)) * (1.0 - 0.6 * checks);
    let ash = vec3f(0.3, 0.29, 0.27) * (0.7 + 0.6 * rock_noise(m * 37.0));
    albedo *= mix(1.0, 0.45, scorch);
    albedo = mix(albedo, coal, charred);
    albedo = mix(albedo, ash, burnt * 0.3 * smoothstep(0.93, 1.02, along) * (1.0 - checks));
    roughness = mix(roughness, 0.92, charred);
  }
  return Solid(albedo, look.normal, roughness, look.f0, look.occlusion);
}`,
  };
}

/** Values or TSL nodes. */
export interface RockInputs {
  /** 0..1 per instance. */
  seed?: unknown;
  /** Elevation up to which the stone is wet, metres. Default: dry. */
  wetLine?: unknown;
  /** Elevation of the ground next to the stone. */
  ground?: unknown;
  /** 0..1 sand near the ground. */
  dust?: unknown;
  sand?: unknown;
  /** 0..1 growth below `waterline`. */
  algae?: unknown;
  waterline?: unknown;
  footprint?: unknown;
}

export interface RockNodes { albedo: Node<'vec3'>; normalWorld: Node<'vec3'>; normalView: Node<'vec3'>; roughness: Node<'float'>; occlusion: Node<'float'>; film: Node<'float'> }

/** The same look for any material of three.js on an ordinary Mesh with uniform scale. */
export function rockNodes(library: RockLibrary, rock: Rock, inputs: RockInputs = {}): RockNodes {
  const entry = wgslFn(/* wgsl */`
fn rock_node(${TEXTURES}uv: vec2<f32>, local: vec3<f32>, world: vec3<f32>, normal: vec3<f32>, model: mat4x4<f32>, seed: f32, grain: f32, footprint: f32,
    tint: vec3<f32>, grains: vec4<f32>, wetLine: f32, ground: f32, dust: f32, sand: vec3<f32>, algae: f32, waterline: f32) -> mat4x4<f32> {
  let scale = length(model[0].xyz);
  var P: rock_Point;
  P.uv = uv;
  P.local = local;
  P.world = world;
  P.normal = normalize(normal);
  P.turn = mat3x3f(model[0].xyz, model[1].xyz, model[2].xyz) * (1.0 / scale);
  P.scale = scale;
  P.seed = seed;
  P.grain = grain;
  P.footprint = footprint;
  P.tint = tint;
  P.grains = grains;
  var L: rock_Place;
  // The lab has no water: a calm level, and the line up to which the stone is wet.
  let band = rock_wet_band(world.y, wetLine, vec2f(waterline, select(0.0, 1.0, wetLine > waterline)), local * scale);
  L.wet = band.x;
  L.film = band.y;
  L.ground = ground;
  L.dust = dust;
  L.sand = sand;
  L.damp = 0.0;
  L.algae = algae;
  L.waterline = waterline;
  let look = rock_look(rockAlbedo, rockNormal, rockSurface, rockDetail, rockSmp, rockDetailSmp, P, L);
  return mat4x4f(vec4f(look.albedo, look.roughness), vec4f(look.normal, look.occlusion), vec4f(look.f0, look.film, look.height, 0.0), vec4f(0.0));
}`, [wgsl(rockWgsl)] as never) as unknown as (args: object) => { toVar(): { element(i: number): { xyz: Node<'vec3'>; w: Node<'float'>; y: Node<'float'> } } };
  const look = entry({
    ...textures(library, rock), uv: uv(), local: positionLocal, world: positionWorld, normal: normalWorldGeometry, model: modelWorldMatrix,
    seed: 0.5, grain: GRAIN[rock.sizeClass], footprint: 1, tint: uniform(rockTint(rock)), grains: uniform(rockGrains(rock)), wetLine: -1e3, ground: -1e3, dust: 1, sand: vec3(...SAND_ALBEDO.toArray()), algae: 0, waterline: 0,
    ...inputs,
  }).toVar();
  const [a, b, c] = [look.element(0), look.element(1), look.element(2)];
  const normalView = cameraViewMatrix.mul(vec4(b.xyz, 0)).xyz;
  return { albedo: a.xyz, roughness: a.w, normalWorld: b.xyz, normalView, occlusion: b.w, film: c.y };
}
