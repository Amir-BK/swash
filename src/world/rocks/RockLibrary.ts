/**
 * Stones, shells, driftwood and pebbles: geometry, textures and mass properties. No scene logic in here.
 *
 *   const rocks = await RockLibrary.load(renderer, { onProgress: (f) => bar.set(f) });
 *   const boulder = rocks.get('boulder_dome');
 *
 * Metres, Y up, origin at the centre of mass. Sources: tools/assets/build.mjs, CC0 scans from Poly Haven.
 */
import type { BufferGeometry, Texture, WebGPURenderer } from 'three/webgpu';
import { readMeshes } from './geometry.ts';
import manifestJson from './manifest.json';
import { TextureReader } from './textures.ts';
import type { FileSet, Manifest, ManifestRock, Rock, RockMaps, RockShape, SizeClass, Triple, Rotation } from './types.ts';

export type * from './types.ts';

const manifest = manifestJson as unknown as Manifest;

export interface RockLibraryOptions {
  /** 0..1, by bytes. */
  onProgress?: (fraction: number) => void;
  /** Folder with the files, ends with a slash. Default: assets/rocks/ next to the page of the app. */
  base?: string;
  /** Load only these rocks; 'pebbles' stands for all of them. Default: everything. */
  only?: readonly string[];
  /** Samples along the long side of a stretched pixel. */
  anisotropy?: number;
  /** For tests: pretend that the graphics chip cannot read BC7. */
  forceFallback?: boolean;
  signal?: AbortSignal;
}

export class RockLibrary {
  /** Edge length in metres of one tile of `detail`. */
  readonly detailTile = manifest.detail.tile;

  private constructor(
    /** Stones, shells and wood, large to small. */
    readonly rocks: readonly Rock[],
    /** Sixteen tiny stones that share one set of maps. */
    readonly pebbles: readonly Rock[],
    /** Tileable close-up structure for all stones: rg normal, b brightness (0.5 = 1), a height. */
    readonly detail: Texture,
    /** True if the maps are BC7, false if the chip needed an unpacked copy at half the resolution. */
    readonly compressed: boolean,
  ) {}

  /** Every id `get` understands, without loading anything. */
  static get ids(): string[] { return [...manifest.rocks.map((r) => r.id), ...manifest.pebbles.parts.map((p) => p.id)]; }

  static async load(renderer: WebGPURenderer, options: RockLibraryOptions = {}): Promise<RockLibrary> {
    await renderer.init();
    const { only, signal, onProgress } = options;
    const base = options.base ?? `${import.meta.env.BASE_URL}assets/rocks/`;
    const wanted = (id: string): boolean => !only || only.includes(id);
    const entries = manifest.rocks.filter((r) => wanted(r.id));
    const withPebbles = wanted('pebbles') || manifest.pebbles.parts.some((p) => wanted(p.id));
    const sets: Pick<ManifestRock, 'files' | 'bytes'>[] = withPebbles ? [...entries, manifest.pebbles] : entries;

    const total = manifest.detail.bytes + sets.reduce((s, e) => s + e.bytes.mesh + e.bytes.albedo + e.bytes.normal + e.bytes.surface, 0);
    let done = 0;
    const fetchFile = async (name: string): Promise<ArrayBuffer> => {
      const answer = await fetch(base + name, { signal });
      // A development server answers unknown paths with a web page.
      if (!answer.ok || answer.headers.get('content-type')?.startsWith('text/html')) throw new Error(`${base}${name}: ${answer.ok ? 'missing' : answer.status}`);
      const body = await answer.arrayBuffer();
      done += body.byteLength;
      onProgress?.(Math.min(1, done / total));
      return body;
    };

    const reader = new TextureReader(renderer, options.anisotropy ?? 8, options.forceFallback);
    const readMaps = async (files: FileSet): Promise<RockMaps> => {
      const [albedo, normal, surface] = await Promise.all([files.albedo, files.normal, files.surface].map(async (f) => reader.read(f, await fetchFile(f))));
      return { albedo, normal, surface };
    };
    const detail = fetchFile(manifest.detail.file).then((f) => reader.read('rock_detail', f, true));
    const rocks = Promise.all(entries.map(async (entry): Promise<Rock> => {
      const [meshes, maps] = await Promise.all([fetchFile(entry.files.mesh).then(readMeshes), readMaps(entry.files)]);
      const low = need(meshes, 'low');
      return { ...assemble(entry, meshes, '', ['lod0', 'lod1', 'lod2'], entry.hull.gap), low, maps, lodErrors: entry.lods.map((l) => l.error), flecks: entry.flecks, meanAlbedo: entry.meanAlbedo };
    }));
    const pebbles = !withPebbles ? [] : Promise.all([fetchFile(manifest.pebbles.files.mesh).then(readMeshes), readMaps(manifest.pebbles.files)]).then(([meshes, maps]) =>
      manifest.pebbles.parts.map((part): Rock => {
        const rock = assemble({ ...part, sizeClass: 'pebble', scale: manifest.pebbles.scale, density: manifest.pebbles.density }, meshes, `${part.id}_`, ['lod0', 'lod1'], part.hull.gap);
        return { ...rock, low: rock.lods[1], maps, lodErrors: part.lods.map((l) => l.error), flecks: { dark: 0, pale: 0 }, meanAlbedo: manifest.pebbles.meanAlbedo };
      }));
    const library = new RockLibrary(await rocks, await pebbles, await detail, reader.native);
    reader.dispose();
    onProgress?.(1);
    return library;
  }

  /** A stone, shell or pebble by id. Throws for unknown or unloaded ids. */
  get(id: string): Rock {
    const found = this.rocks.find((r) => r.id === id) ?? this.pebbles.find((r) => r.id === id);
    if (!found) throw new Error(`No rock called '${id}'. Loaded: ${[...this.rocks, ...this.pebbles].map((r) => r.id).join(', ')}`);
    return found;
  }

  byClass(sizeClass: SizeClass): readonly Rock[] {
    return sizeClass === 'pebble' ? this.pebbles : this.rocks.filter((r) => r.sizeClass === sizeClass);
  }

  dispose(): void {
    for (const r of [...this.rocks, ...this.pebbles]) {
      for (const g of [...r.lods, r.low]) g.dispose();
      for (const t of Object.values(r.maps) as Texture[]) t.dispose();
    }
    this.detail.dispose();
  }
}

/** Mass in kg and principal moments of inertia in kg m^2 of a uniformly scaled object. */
export function massAt(shape: RockShape, scale: number, density = shape.density): { mass: number; inertia: Triple; rotation: Rotation } {
  return {
    mass: density * shape.volume * scale ** 3,
    inertia: shape.principalInertia.map((i) => density * i * scale ** 5) as Triple,
    rotation: shape.principalRotation,
  };
}

function need(meshes: Map<string, BufferGeometry>, name: string): BufferGeometry {
  const g = meshes.get(name);
  if (!g) throw new Error(`Mesh '${name}' is missing, the asset files do not match manifest.json`);
  return g;
}

function assemble(entry: RockShape, meshes: Map<string, BufferGeometry>, prefix: string, levels: string[], hullGap: number): Omit<Rock, 'low' | 'maps' | 'lodErrors' | 'flecks' | 'meanAlbedo'> {
  const { id, sizeClass, dimensions, min, max, radius, volume, surfaceArea, density, inertia, principalInertia, principalRotation, rest, scale } = entry;
  const hull = need(meshes, `${prefix}hull`);
  return {
    id, sizeClass, dimensions, min, max, radius, volume, surfaceArea, density, inertia, principalInertia, principalRotation, rest, scale,
    size: Math.max(...dimensions),
    lods: levels.map((l) => need(meshes, prefix + l)),
    hull: hull.getAttribute('position').array as Float32Array,
    hullIndex: Uint32Array.from(hull.getIndex()!.array),
    hullGap,
  };
}
