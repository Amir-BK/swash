/**
 * The sky in three.js. Either include `skyCode` through library() or shader() of ../wgsl.ts and call
 * the WGSL functions with the wrapped textures, or use the ready-made TSL nodes below.
 */
import type { Node, Texture } from 'three/webgpu';
import { sampler, texture, wgslFn } from 'three/tsl';
import { wrapTexture } from '../../gpu/textures.ts';
import skyCode from '../../shaders/sky.wgsl?raw';
import { library } from '../wgsl.ts';
import type { Sky } from './sky.ts';

export { skyCode };

/** Textures of the sky for three.js materials, shared with the GPU kernels without copies. */
export interface SkyTextures { view: Texture; reflection: Texture; data: Texture; cirrus: Texture }

export function wrapSky(sky: Sky): SkyTextures {
  return {
    view: wrapTexture(sky.view),
    reflection: wrapTexture(sky.reflection),
    data: wrapTexture(sky.parameters, { filter: 'nearest' }),
    cirrus: wrapTexture(sky.cirrus, { wrap: 'repeat' }),
  };
}

type Value = Node | number;

export interface SkyNodes {
  readonly textures: SkyTextures;
  /** Smooth sky radiance in a direction, without discs, stars and clouds. */
  radiance(dir: Node): Node;
  /** Everything behind the scene except the solar disc. `pixelAngle` = 2 tan(fovY / 2) / height in pixels. */
  background(dir: Node, pixelAngle: Value): Node;
  /** The solar disc, seen through the clouds. Add it to `background`, keep it out of reflections. */
  sunDisc(dir: Node, pixelAngle: Value): Node;
  /** Prefiltered radiance for the mirror direction of a surface, perceptual roughness 0..1. */
  reflection(dir: Node, roughness: Value): Node;
  /** Irradiance of sky and ground. Diffuse radiance = albedo / PI * this. */
  irradiance(normal: Node): Node;
  /** Haze between the eye and a surface `distance` metres away in direction `dir`. */
  aerial(radiance: Node, distance: Value, dir: Node): Node;
}

export function createSkyNodes(sky: Sky): SkyNodes {
  const textures = wrapSky(sky);
  const view = texture(textures.view);
  const reflection = texture(textures.reflection);
  const data = texture(textures.data);
  const cirrus = texture(textures.cirrus);
  const smp = sampler(view);
  const cirrusSmp = sampler(cirrus);
  const wrap = (code: string): ((args: Record<string, unknown>) => Node) => wgslFn(code, [library(skyCode)] as never) as never;

  const radiance = wrap('fn skyRadiance(view: texture_2d<f32>, smp: sampler, dir: vec3<f32>) -> vec3<f32> { return sky_radiance(view, smp, dir); }');
  const background = wrap(`fn skyBackground(view: texture_2d<f32>, cirrus: texture_2d<f32>, data: texture_2d<f32>, smp: sampler, cirrusSmp: sampler, dir: vec3<f32>, pixelAngle: f32) -> vec3<f32> {
  return sky_background(view, cirrus, data, smp, cirrusSmp, dir, pixelAngle);
}`);
  const sunDisc = wrap(`fn skySun(cirrus: texture_2d<f32>, data: texture_2d<f32>, cirrusSmp: sampler, dir: vec3<f32>, pixelAngle: f32) -> vec3<f32> {
  return sky_sun(cirrus, data, cirrusSmp, dir, pixelAngle);
}`);
  const mirrored = wrap('fn skyReflection(reflection: texture_2d<f32>, smp: sampler, dir: vec3<f32>, roughness: f32) -> vec3<f32> { return sky_reflection(reflection, smp, dir, roughness); }');
  const irradiance = wrap('fn skyIrradiance(normal: vec3<f32>, data: texture_2d<f32>) -> vec3<f32> { return sky_irradiance(normal, data); }');
  const aerial = wrap(`fn skyAerial(view: texture_2d<f32>, smp: sampler, data: texture_2d<f32>, radiance: vec3<f32>, distance: f32, dir: vec3<f32>) -> vec3<f32> {
  return sky_aerial_apply(view, smp, data, radiance, distance, dir);
}`);

  return {
    textures,
    radiance: (dir) => radiance({ view, smp, dir }),
    background: (dir, pixelAngle) => background({ view, cirrus, data, smp, cirrusSmp, dir, pixelAngle }),
    sunDisc: (dir, pixelAngle) => sunDisc({ cirrus, data, cirrusSmp, dir, pixelAngle }),
    reflection: (dir, roughness) => mirrored({ reflection, smp, dir, roughness }),
    irradiance: (normal) => irradiance({ normal, data }),
    aerial: (colour, distance, dir) => aerial({ view, smp, data, radiance: colour, distance, dir }),
  };
}
