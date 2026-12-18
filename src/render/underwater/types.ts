import type { PerspectiveCamera, Vector3 } from 'three/webgpu';
import type { Resource } from '../../gpu/kernel.ts';
import type { PingPong } from '../../gpu/textures.ts';

/** Textures of the simulation and the caustic map. Ping-pong pairs are read through `.read` every frame. */
export interface UnderwaterSources {
  /** rg32float: level, depth. */
  surface: GPUTexture;
  /** rgba16float: velocity x, z, breaking, vertical speed of the level. */
  flow: GPUTexture;
  /** rgba16float: density, aeration, turbidity. */
  foam: PingPong;
  /** r32float */
  sandHeight: PingPong;
  /** src/render/Caustics.ts */
  caustics: { texture: GPUTexture; centre: readonly [number, number]; shear: readonly [number, number]; extent: number };
}

/**
 * Height of the water surface as it is drawn. The waterline on the lens is computed from it,
 * so it has to agree with the vertex stage of the water mesh to about a millimetre.
 *
 *   fn under_level(xz: vec2f, water: vec2f) -> f32
 *
 * `water` is Water.surface sampled bilinearly at xz (level, depth). The hook may read the module's
 * own `surf` (Water.surface) and `smp` (linear, clamp to edge) to sample it the way the mesh does,
 * for example with a cubic B-spline. Its own bindings: @group(0) @binding(24) and up.
 */
export interface LevelHook { code: string; bindings: Record<string, Resource> }

export interface UnderwaterView {
  /** matrixWorld, fov, aspect, near and far are read; projection matrices are not. */
  camera: PerspectiveCamera;
  /** Offset of the samples from the pixel centres in pixels, as passed to setViewOffset. */
  jitter: [number, number];
  /** Internal resolution of the scene. */
  width: number;
  height: number;
  /** Resolution after the temporal resolve. */
  outWidth: number;
  outHeight: number;
  /** The scene depth may be larger than the picture: pixel (0, 0) of the picture is texel `sceneOffset` of it. */
  sceneOffset?: [number, number];
  /** Towards the sun. */
  sun: Vector3;
  /** Illuminance across the rays. */
  sunLight: Vector3;
  /** Illuminance of a horizontal plane from the sky. */
  skyLight: readonly [number, number, number];
  seaLevel: number;
  /** Seconds; may start anywhere. */
  time: number;
  dt: number;
}

/** What the rest of the application may want to know, one to three frames old. */
export interface Submersion {
  /** 0 = the whole picture is seen through air, 1 = through water. */
  amount: number;
  /** Depth of the eye below the surface in metres, negative above it. */
  depth: number;
  /** Water level at the eye. */
  level: number;
  /** Water depth at the eye in metres. */
  water: number;
}
