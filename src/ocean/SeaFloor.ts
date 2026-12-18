/**
 * The sea floor of the sea field (docs/notes/ocean-scales.md): `sea_floor(xz)` in
 * seafloor.wgsl, baked to r32float, SEA_CELLS x SEA_CELLS over SEA_SIZE metres around the origin.
 * Inside the simulated square it is island_height; outside it is the cay's own shelf by distance from
 * the shoreline, with an optional bar, flat at SEA_FAR_DEPTH from `flat` metres on.
 *
 * Not used by the app yet. The lab (lab/sea) bakes it, reads it back and draws it.
 */
import { DOMAIN, FAR_DEPTH, ISLAND_AXES, ISLAND_CENTRE, WORLD_WGSL } from '../app/contracts.ts';
import { Kernel } from '../gpu/kernel.ts';
import { UniformStruct } from '../gpu/struct.ts';
import { makeTexture } from '../gpu/textures.ts';
import islandCode from '../shaders/island.wgsl?raw';
import noiseCode from '../shaders/noise.wgsl?raw';
import { SHELF_DEPTH } from './longwaves.ts';
import seafloorCode from './seafloor.wgsl?raw';

/** Depth of the open sea beyond the shelf, h_far (FAR_DEPTH in app/contracts.ts). */
export const SEA_FAR_DEPTH = FAR_DEPTH;
/** Side of the sea field in metres, centred on the origin. */
export const SEA_SIZE = 512;
/** Cells per side of the sea field (2 m). */
export const SEA_CELLS = 256;
/** The cay's ellipse: centre and semi-axes, ISLAND_CENTRE and ISLAND_AXES of app/contracts.ts. */
export const CAY_CENTRE: [number, number] = [...ISLAND_CENTRE];
export const CAY_AXES: [number, number] = [...ISLAND_AXES];

export interface SeaBar {
  /** The bar exists at all. The user has not decided yet whether the cay gets one. */
  on: boolean;
  /** Distance of the crest from the shoreline, m. */
  distance: number;
  /**
   * Depth of the crest below datum, m. A crest deeper than the floor at `distance` leaves the floor as
   * it is. The default 1.9 m is the shallowest crest (in 0.1 m steps) at which the default swell passes
   * the bar without foam also at tide -0.5 m (highest crest 0.76 h, foam from 0.78 h); a 1 m swell breaks
   * on it at tide 0 (lab/sea `runStates`, docs/notes/sea-field.md 5). Note 3.6's first proposal, 1.5 m,
   * breaks the default swell already at -0.3 m tide; 1.8 m touches 0.78 h at -0.5 m.
   */
  crest: number;
  /** Half widths of the cross-section seawards and landwards of the crest, m. */
  seaward: number;
  landward: number;
  /**
   * The bar covers the seaward side: full where the direction from the cay's centre has a component
   * of more than arc + 0.4 towards -z, none below arc. -0.3 wraps it round the cay's ends.
   */
  arc: number;
  /** Direction of the gap from the cay's centre, radians from -z towards +x. */
  gapAngle: number;
  /** Width of the gap at the crest and the width of its soft edges, m. */
  gapWidth: number;
  gapEdge: number;
}

export interface SeaFloorSettings {
  bar: SeaBar;
  /** The floor is flat at SEA_FAR_DEPTH from this distance from the origin on, m. */
  flat: number;
  /** The radial levelling starts here, m. */
  flatFrom: number;
  /** Width of the run from the square's edge to the open shelf outside the square, m. */
  blend: number;
  /** Shoreline distances between which the near (island_distance) and the far distance mix, m. */
  distNear: number;
  distFar: number;
}

export const DEFAULT_BAR: SeaBar = { on: true, distance: 70, crest: 2.0, seaward: 18, landward: 12, arc: -0.3, gapAngle: 0.35, gapWidth: 26, gapEdge: 10 };
export const DEFAULT_FLOOR: SeaFloorSettings = { bar: DEFAULT_BAR, flat: 190, flatFrom: 130, blend: 8, distNear: 30, distFar: 60 };

const PARAMS = {
  centre: 'vec2f', axes: 'vec2f', gapDir: 'vec2f',
  squareHalf: 'f32', shelf: 'f32', farDepth: 'f32', flatAt: 'f32', flatFrom: 'f32', blend: 'f32', distNear: 'f32', distFar: 'f32',
  bar: 'f32', barDistance: 'f32', barCrest: 'f32', barSea: 'f32', barLand: 'f32', barArc: 'f32', gapWidth: 'f32', gapEdge: 'f32',
  size: 'f32', cell: 'f32',
} as const;

export class SeaFloor {
  /** r32float floor height (m), texel (i, j) at x = (i + 0.5) cell - size / 2, z likewise. */
  readonly texture: GPUTexture;
  readonly params: UniformStruct<typeof PARAMS>;
  /** WGSL library: SeaFloorParams struct, noise, island and sea_floor(). Declare `F` before using it. */
  readonly library: string;
  readonly settings: SeaFloorSettings;
  private readonly bakeKernel: Kernel;
  private readonly probeKernel: Kernel;

  constructor(private readonly device: GPUDevice, settings: Partial<SeaFloorSettings> = {}, readonly cells = SEA_CELLS, readonly size = SEA_SIZE) {
    this.settings = { ...DEFAULT_FLOOR, ...settings, bar: { ...DEFAULT_BAR, ...settings.bar } };
    this.params = new UniformStruct(device, 'SeaFloorParams', PARAMS);
    this.library = `${this.params.wgsl}\n${noiseCode}\n${WORLD_WGSL}\n${islandCode}\n${seafloorCode}\n`;
    const code = /* wgsl */ `${this.library}
@group(0) @binding(0) var<uniform> F: SeaFloorParams;
@group(0) @binding(1) var floorOut: texture_storage_2d<r32float, write>;
@group(0) @binding(2) var<storage, read> probeIn: array<vec2f>;
@group(0) @binding(3) var<storage, read_write> probeOut: array<vec2f>;

@compute @workgroup_size(8, 8)
fn bake(@builtin(global_invocation_id) id: vec3u) {
  let n = textureDimensions(floorOut);
  if (id.x >= n.x || id.y >= n.y) { return; }
  let p = (vec2f(id.xy) + 0.5) * F.cell - 0.5 * F.size;
  textureStore(floorOut, id.xy, vec4f(sea_floor(p), 0.0, 0.0, 0.0));
}

// x = sea_floor, y = island_height at the given points.
@compute @workgroup_size(64)
fn probe(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&probeIn)) { return; }
  let p = probeIn[id.x];
  probeOut[id.x] = vec2f(sea_floor(p), island_height(p));
}
`;
    this.bakeKernel = new Kernel(device, { label: 'seafloor.bake', code, entry: 'bake' });
    this.probeKernel = new Kernel(device, { label: 'seafloor.probe', code, entry: 'probe' });
    this.texture = makeTexture(device, { label: 'seafloor', width: cells, format: 'r32float' });
    this.set(this.settings);
  }

  /** New settings; call bake() afterwards. */
  set(settings: Partial<SeaFloorSettings>): void {
    Object.assign(this.settings, settings, { bar: { ...this.settings.bar, ...settings.bar } });
    const s = this.settings;
    const b = s.bar;
    this.params.set({
      centre: CAY_CENTRE, axes: CAY_AXES, gapDir: [Math.sin(b.gapAngle), -Math.cos(b.gapAngle)],
      squareHalf: DOMAIN / 2, shelf: SHELF_DEPTH, farDepth: SEA_FAR_DEPTH, flatAt: s.flat, flatFrom: s.flatFrom, blend: s.blend, distNear: s.distNear, distFar: s.distFar,
      bar: b.on ? 1 : 0, barDistance: b.distance, barCrest: b.crest, barSea: b.seaward, barLand: b.landward, barArc: b.arc, gapWidth: b.gapWidth, gapEdge: b.gapEdge,
      size: this.size, cell: this.size / this.cells,
    }).flush();
  }

  bake(encoder?: GPUCommandEncoder): void {
    const enc = encoder ?? this.device.createCommandEncoder({ label: 'seafloor' });
    const pass = enc.beginComputePass({ label: 'seafloor.bake' });
    this.bakeKernel.dispatch(pass, this.bakeKernel.group({ F: this.params, floorOut: this.texture }), this.cells, this.cells);
    pass.end();
    if (!encoder) this.device.queue.submit([enc.finish()]);
  }

  /** sea_floor and island_height at points (x0, z0, x1, z1, ...): pairs in the result. Waits for the GPU. */
  async probe(points: Float32Array): Promise<Float32Array> {
    const count = points.length / 2;
    const input = this.device.createBuffer({ label: 'seafloor.probe.in', size: Math.max(16, points.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const output = this.device.createBuffer({ label: 'seafloor.probe.out', size: Math.max(16, points.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const read = this.device.createBuffer({ label: 'seafloor.probe.read', size: Math.max(16, points.byteLength), usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(input, 0, points);
    const enc = this.device.createCommandEncoder({ label: 'seafloor.probe' });
    const pass = enc.beginComputePass({ label: 'seafloor.probe' });
    this.probeKernel.dispatch(pass, this.probeKernel.group({ F: this.params, probeIn: input, probeOut: output }), count);
    pass.end();
    enc.copyBufferToBuffer(output, 0, read, 0, points.byteLength);
    this.device.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(read.getMappedRange().slice(0, points.byteLength));
    read.unmap();
    for (const b of [input, output, read]) b.destroy();
    return out;
  }
}
