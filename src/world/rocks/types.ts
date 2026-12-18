/** Data of the stones, shells and driftwood as they come out of tools/assets/build.mjs. */
import type { BufferGeometry, Texture } from 'three/webgpu';

export type SizeClass = 'large' | 'medium' | 'small' | 'pebble' | 'shell' | 'wood';
export type Triple = [number, number, number];
/** x, y, z, w */
export type Rotation = [number, number, number, number];

/** A way the object can lie on flat ground. */
export interface RestPose {
  /** Object to world. */
  rotation: Rotation;
  /** Height of the centre of mass above the ground, metres at scale 1. */
  height: number;
  /** Energy needed to tip it over, as a share of the height. Larger is steadier. */
  stability: number;
}

export interface RockMaps {
  /** Linear colour after sampling (sRGB format). Alpha: field of the baked flecks, unused since rock_grains in rock.wgsl. */
  albedo: Texture;
  /** OBJECT SPACE normal, rgb * 2 - 1. No tangents: rotate it like the mesh. */
  normal: Texture;
  /** Occlusion, roughness, height (0.5 = undisturbed surface, less in hollows and cracks), weathered crust. */
  surface: Texture;
}

/** Everything that follows from the shape. Metres at scale 1, Y up, origin at the centre of mass. */
export interface RockShape {
  id: string;
  sizeClass: SizeClass;
  dimensions: Triple;
  min: Triple;
  max: Triple;
  /** Distance of the farthest point from the origin. */
  radius: number;
  /** Cubic metres; grows with scale^3. */
  volume: number;
  surfaceArea: number;
  /** kg per cubic metre. */
  density: number;
  /** Inertia about the centre of mass for density 1: xx, yy, zz, xy, xz, yz. Grows with scale^5. */
  inertia: [number, number, number, number, number, number];
  /** The same in its own axes, and the rotation from those axes to the object. */
  principalInertia: Triple;
  principalRotation: Rotation;
  /** Steadiest first. */
  rest: RestPose[];
  /** Range of scales at which grain and detail still look right. */
  scale: [number, number];
}

export interface Rock extends RockShape {
  /** Longest side in metres at scale 1. */
  size: number;
  /** Finest first; position, normal and uv as 32 bit floats, indexed. */
  lods: BufferGeometry[];
  /** Deviation of every level from the finest one in metres at scale 1. */
  lodErrors: number[];
  /** Points of the convex hull, xyz, at most 64. */
  hull: Float32Array;
  /** Triangles of the hull, outward. */
  hullIndex: Uint32Array;
  /** How far the hull leaves hull points of the full shape outside, metres at scale 1. */
  hullGap: number;
  /** Closed two-manifold without seams for height maps and buoyancy: positions and index only. */
  low: BufferGeometry;
  maps: RockMaps;
  /** Share of the surface covered by dark and pale mineral grains. */
  flecks: { dark: number; pale: number };
  /** Average colour of the albedo map, linear. */
  meanAlbedo: Triple;
}

export interface FileSet<T = string> { mesh: T; albedo: T; normal: T; surface: T }

interface LevelInfo { triangles: number; error: number }

/** One entry of manifest.json. */
export interface ManifestRock extends RockShape {
  source: string;
  files: FileSet;
  bytes: FileSet<number>;
  textureSize: { albedo: number; normal: number; surface: number };
  gpuBytes: number;
  /** Average colour, linear. */
  meanAlbedo: Triple;
  lods: LevelInfo[];
  low: LevelInfo;
  hull: { vertices: number; volume: number; gap: number };
  flecks: { dark: number; pale: number };
}

export interface ManifestPebble extends RockShape {
  lods: LevelInfo[];
  hull: { vertices: number; gap: number };
}

export interface Manifest {
  detail: { file: string; tile: number; bytes: number };
  rocks: ManifestRock[];
  pebbles: Pick<ManifestRock, 'id' | 'files' | 'bytes' | 'scale' | 'density' | 'textureSize' | 'gpuBytes' | 'meanAlbedo'> & { parts: ManifestPebble[] };
}
