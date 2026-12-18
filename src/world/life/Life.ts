/**
 * Plants of the beach: seagrass meadows on the sandy bed from about 0.8 m depth outwards, seaweed on the fixed
 * stones where the water stays, marram on the dunes. One field over the simulated square tells all of them how far
 * to lean: the simulated current where there is water, the wind with drifting gusts where it is dry (field.wgsl).
 * Meadows and tussocks are scattered afresh every frame on the GPU from the live sand (scatter.wgsl) and drawn with
 * indirect draws; seaweed is placed once from the stone meshes (algae.ts).
 *
 *   const life = new Life(view, world, quality.life, { rocks: placed }); // without rocks: no seaweed
 *   view.scene.add(life.group);
 *   view.extras.push(life); // View.render calls life.encode(pre, profiler) after the sun shadow
 */
import {
  BufferAttribute, BufferGeometry, DoubleSide, Group, IndirectStorageBufferAttribute, InstancedBufferGeometry, Matrix4, Mesh, NodeMaterial,
  StorageBufferAttribute, Vector4, type Texture,
} from 'three/webgpu';
import {
  Fn, cameraProjectionMatrix, cameraViewMatrix, float, instanceIndex, outputStruct, sampler, storage, struct, texture, uint, uniform, varyingProperty,
  vec2, vec4, vertexIndex, wgslFn,
} from 'three/tsl';
import { DOMAIN } from '../../app/contracts.ts';
import { compileModule, Kernel, type KernelGroup } from '../../gpu/kernel.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { PingPong, wrapTexture } from '../../gpu/textures.ts';
import { Frame } from '../../render/Frame.ts';
import type { View } from '../../render/View.ts';
import { library, split } from '../../render/wgsl.ts';
import noiseCode from '../../shaders/noise.wgsl?raw';
import type { World } from '../../sim/World.ts';
import type { Placed } from '../Scenery.ts';
import { FROND_FLOATS, FROND_STRANDS, placeAlgae } from './algae.ts';
import algaeCode from './algae.wgsl?raw';
import fieldCode from './field.wgsl?raw';
import lightCode from './light.wgsl?raw';
import marramCode from './marram.wgsl?raw';
import plantsCode from './plants.wgsl?raw';
import scatterCode from './scatter.wgsl?raw';
import seagrassCode from './seagrass.wgsl?raw';
import shadowCode from './shadow.wgsl?raw';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tsl = any;

/** Everything about the plants that scales with GPU power. The values per level are in app/quality.ts. */
export interface LifeQuality {
  /** Cells per side of the sway field over the simulated square. */
  field: number;
  seagrass: {
    /** Candidate shoots per 2 m tile, at most 512: a quarter of that per square metre where the meadow is dense. */
    candidates: number;
    /** Radius of full density, radius where thinning turns from 1/d to 1/d^2, range; metres from the eye. */
    full: number; thin: number; reach: number;
    /** Shoots with all leaves up to `near` metres, a single strip beyond; the leaves merge over `band` metres. */
    near: number; band: number;
    leaves: number; segments: number; farSegments: number;
    caps: [near: number, far: number];
  };
  marram: {
    /** Grid of tussock candidates, metres; up to three tussocks per cell where the cover is dense. */
    cell: number;
    near: number; band: number; reach: number;
    leaves: number; farLeaves: number; segments: number; farSegments: number;
    caps: [near: number, far: number];
  };
  /** Seaweed: tufts per square metre of overgrown stone, fronds per tuft, segments per strand. */
  algae: { density: number; fronds: number; segments: number };
  /** Seagrass and marram cast sun shadows: the canopy darkens the sand under a meadow. */
  shadows: boolean;
}

export interface LifeOptions {
  /** Stones as placed; seaweed grows on the fixed ones. Without them there is no seaweed. */
  rocks?: Placed[];
}

const TILE = 2;
/** Metres around a campfire (Scene.mood.camp) where the sand is trodden bare: the fire, its wood and the log to sit on. */
const CLEARING = 2.6;
/** Mean sea level of the contracts (y = 0): the still-water datum the plants grow by, whatever the tide does. */
const MEAN_SEA_LEVEL = 0;
/** The shared WGSL of the plants with the side of the simulated square in front of it. */
const PLANTS = `const LIFE_DOMAIN = ${DOMAIN}.0;\n${plantsCode}`;
/** Shadow uv to clip space: undoes the bias in SunShadow.matrices. */
const UNBIAS = new Matrix4().set(2, 0, 0, -1, 0, -2, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1);

/** What the vertex functions hand to the fragment functions, see the entry points in the species files. */
const LifeOut = struct({ c0: 'vec4', c1: 'vec4', c2: 'vec4', c3: 'vec4', c4: 'vec4' } as never, 'LifeOut');

/** Like shader() in render/wgsl.ts, plus the LifeOut struct. */
function entry(code: string, includes: string[]): (frame: Frame, args: Record<string, unknown>) => Tsl {
  const fn = wgslFn(code.replace('(', '(frame_: vec4<f32>, '), [library(Frame.wgsl), LifeOut, ...includes.map(library)] as never) as unknown as (args: object) => Tsl;
  return (frame, args) => fn({ frame_: frame.node.element(0 as never), ...args });
}

/** Vertex entry, fragment entry and the rest of a species file. */
function species(code: string, name: string): { vertex: string; fragment: string; rest: string } {
  const v = split(code, `${name}_main`);
  const f = split(v.rest, `${name}_fragment`);
  return { vertex: v.fn, fragment: f.fn, rest: f.rest };
}

/** Index buffer of `leaves` ribbons of `seg` segments, two vertices per row. */
function ribbons(leaves: number, seg: number): Uint16Array {
  const out: number[] = [];
  for (let k = 0; k < leaves; k++) {
    const base = k * (seg + 1) * 2;
    for (let r = 0; r < seg; r++) {
      const a = base + 2 * r;
      out.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }
  return Uint16Array.from(out);
}

/** Index buffer of a frond: `strands` straps of `seg` segments, three vertices per row, edge, midrib, edge. */
function fronds(strands: number, seg: number): Uint16Array {
  const out: number[] = [];
  for (let k = 0; k < strands; k++) {
    const base = k * (seg + 1) * 3;
    for (let r = 0; r < seg; r++) {
      const a = base + 3 * r;
      out.push(a, a + 1, a + 3, a + 1, a + 4, a + 3, a + 1, a + 2, a + 4, a + 2, a + 5, a + 4);
    }
  }
  return Uint16Array.from(out);
}

interface List {
  name: string;
  cap: number;
  /** Raw storage of the instances, two vec4 each. */
  buffer: GPUBuffer;
  attribute: StorageBufferAttribute;
  indices: Uint16Array;
  /** Byte offset of this list's draw in the shared indirect buffer. */
  offset: number;
  leaves: number;
  segments: number;
}

interface ShadowList {
  list: List;
  pipeline: GPURenderPipeline;
  params: UniformStruct<any>;
  index: GPUBuffer;
  offset: number;
  cascades: number;
  /** By sides of the sway and sand ping-pongs: sway b + 2 * sand b. */
  groups: (GPUBindGroup | undefined)[];
}

type TexNode = { value: Texture };

export class Life {
  readonly group = new Group();
  /** Still-water level the plants grow by: seagrass from 0.8 m below it, marram from 0.8 m above, seaweed around it. */
  readonly datum = MEAN_SEA_LEVEL;
  /** Fronds on the stones. */
  readonly fronds: number;
  private readonly device: GPUDevice;
  private readonly lists: Record<'grassNear' | 'grassFar' | 'duneNear' | 'duneFar', List>;
  private readonly counts: GPUBuffer;
  private readonly args: GPUBuffer;
  private readonly frondBuffer: GPUBuffer | null = null;
  private readonly sway: PingPong;
  private readonly felt: PingPong;
  private readonly swaySides: [Texture, Texture];
  private readonly feltSides: [Texture, Texture];
  private readonly swayNode: TexNode;
  private readonly feltNode: TexNode;
  /** Time now, time one rendered frame ago, significant height of the wind waves. */
  private readonly clock = uniform(new Vector4()) as unknown as { value: Vector4 };
  private readonly fieldParams: UniformStruct<any>;
  private readonly scatterParams: UniformStruct<any>;
  /** Trodden sand around the campfire of the scene, where no marram grows: x, z, radius (0: none). */
  private readonly clearing: [number, number, number, number];
  private readonly k: { field: Kernel; grass: Kernel; dune: Kernel; finish: Kernel };
  private readonly fieldGroups = new Map<string, KernelGroup>();
  private readonly scatterGroups = new Map<GPUTexture, KernelGroup[]>();
  private readonly linear: GPUSampler;
  private readonly shadow: { cascades: UniformStruct<any>[]; cascadeGroups: GPUBindGroup[]; views: GPUTextureView[]; layout: GPUBindGroupLayout; lists: ShadowList[] } | null;
  private readonly frustum = new Matrix4();
  private last = 0;
  private started = false;
  /** Metres the marram's gust patches have run downwind: the mean wind speed integrated over the field's time steps. */
  private drift = 0;

  constructor(private readonly view: View, private readonly world: World, readonly quality: LifeQuality, options: LifeOptions = {}) {
    const device = (this.device = world.device);
    const q = quality;
    const n = q.field;
    const desc = { width: n, format: 'rgba16float' as const };
    this.sway = new PingPong(device, { ...desc, label: 'life.sway' });
    this.felt = new PingPong(device, { ...desc, label: 'life.felt' });
    // Filtered through the linear sampler of the water surface, like View's textures: no sampler slots of their own.
    this.swaySides = [wrapTexture(this.sway.a, { filter: 'nearest' }), wrapTexture(this.sway.b, { filter: 'nearest' })];
    this.feltSides = [wrapTexture(this.felt.a, { filter: 'nearest' }), wrapTexture(this.felt.b, { filter: 'nearest' })];
    this.swayNode = texture(this.swaySides[0]) as never;
    this.feltNode = texture(this.feltSides[0]) as never;
    this.linear = device.createSampler({ label: 'life.linear', magFilter: 'linear', minFilter: 'linear' });

    // Lists of shoots and tussocks, filled on the GPU.
    const storageUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const backend = (view.renderer as unknown as { backend: { get(x: object): { buffer?: GPUBuffer } } }).backend;
    const s = q.seagrass;
    const m = q.marram;
    const make = (name: string, cap: number, indices: Uint16Array, slot: number, leaves: number, segments: number): List => {
      const buffer = device.createBuffer({ label: `life.${name}`, size: cap * 32, usage: storageUsage });
      const attribute = new StorageBufferAttribute(new Float32Array(cap * 8), 4);
      backend.get(attribute).buffer = buffer;
      return { name, cap, buffer, attribute, indices, offset: slot * 20, leaves, segments };
    };
    this.lists = {
      grassNear: make('seagrass.near', s.caps[0], ribbons(s.leaves, s.segments), 0, s.leaves, s.segments),
      grassFar: make('seagrass.far', s.caps[1], ribbons(1, s.farSegments), 1, 1, s.farSegments),
      duneNear: make('marram.near', m.caps[0], ribbons(m.leaves, m.segments), 2, m.leaves, m.segments),
      duneFar: make('marram.far', m.caps[1], ribbons(m.farLeaves, m.farSegments), 3, m.farLeaves, m.farSegments),
    };
    this.counts = device.createBuffer({ label: 'life.counts', size: 16, usage: storageUsage });
    // Indexed indirect draws of 5 words: the four lists, then the four lists with the shadow pass's coarser meshes.
    this.args = device.createBuffer({ label: 'life.args', size: 160, usage: GPUBufferUsage.INDIRECT | storageUsage });
    const init = new Uint32Array(40);
    Object.values(this.lists).forEach((l) => { init[l.offset / 4] = l.indices.length; });
    device.queue.writeBuffer(this.args, 0, init);
    const indirect = new IndirectStorageBufferAttribute(new Uint32Array(40), 1);
    backend.get(indirect).buffer = this.args;

    // Kernels. Their uniform structs are written once here and pasted into the WGSL.
    this.fieldParams = new UniformStruct(device, 'FieldParams', { size: 'f32', dt: 'f32', reset: 'f32', mip: 'f32', wind: 'vec4f', drift: 'f32' });
    const camp = world.scene.mood?.camp;
    this.clearing = camp ? [camp.x, camp.z, CLEARING, 0] : [0, 0, 0, 0];
    this.scatterParams = new UniformStruct(device, 'ScatterParams', {
      eye: 'vec4f', planes: 'array<vec4f,4>', sun: 'vec4f', grass: 'vec4f', lod: 'vec4f', reach: 'vec4f', dune: 'vec4f', caps: 'vec4u', clearing: 'vec4f',
    });
    const field = `${PLANTS}\n${this.fieldParams.wgsl}${noiseCode}\n${world.waves.wgsl}\n${fieldCode}`;
    const scatter = `${this.scatterParams.wgsl}${noiseCode}\n${PLANTS}\n${scatterCode}`;
    this.k = {
      field: new Kernel(device, { label: 'life.field', code: field, entry: 'main' }),
      grass: new Kernel(device, { label: 'life.grass', code: scatter, entry: 'scatter_grass' }),
      dune: new Kernel(device, { label: 'life.dune', code: scatter, entry: 'scatter_dune' }),
      finish: new Kernel(device, { label: 'life.finish', code: scatter, entry: 'scatter_finish' }),
    };

    // Materials. Textures of the view are shared through its nodes, so its ping-pong swaps reach them as well.
    const node = (...sources: GPUTexture[]): TexNode => {
      const found = view.surfaces.nodes.find((x) => sources.includes((x.value as unknown as { sourceTexture: GPUTexture }).sourceTexture));
      if (!found) throw new Error(`life: the view has no texture node for ${sources[0].label}`);
      return found;
    };
    const t = {
      heights: node(world.sand.height.a, world.sand.height.b),
      surf: node(world.water.surface),
      foam: node(world.water.foam.a, world.water.foam.b),
      caustics: node(view.caustics.texture),
      shadowMap: node(view.shadow.texture),
      occlusion: node(view.occlusion.texture),
      skyMap: node(view.sky.reflection),
    };
    const smp = sampler(t.surf as never);
    const frame = view.frame;
    // The libraries of every surface material (Surfaces.base), so the plants compile with whatever the sand needs.
    const shared = view.surfaces.base;
    const lit = [...shared, PLANTS, lightCode];
    const shade = (code: { fragment: string; rest: string }) => {
      const fn = entry(code.fragment, [...lit, code.rest]);
      return (v: Tsl[]): Tsl => fn(frame, { v0: v[0], v1: v[1], v2: v[2], v3: v[3], v4: v[4], heights: t.heights, surf: t.surf, foam: t.foam,
        caustics: t.caustics, shadowMap: t.shadowMap, occlusion: t.occlusion, skyMap: t.skyMap, smp });
    };
    const instances = (l: List) => {
      const data = (storage(l.attribute as never, 'vec4', l.cap * 2) as Tsl).toReadOnly();
      return { a: data.element(instanceIndex.mul(2)), b: data.element(instanceIndex.mul(2).add(1)) };
    };
    const indirectMesh = (l: List, material: NodeMaterial): Mesh => {
      const g = new BufferGeometry();
      g.setIndex(new BufferAttribute(l.indices, 1));
      g.setIndirect(indirect as never, l.offset);
      const mesh = new Mesh(g, material);
      mesh.name = `life.${l.name}`;
      mesh.frustumCulled = false;
      return mesh;
    };

    const grass = species(seagrassCode, 'seagrass');
    const grassVertex = entry(grass.vertex, [PLANTS, grass.rest]);
    const grassFragment = shade(grass);
    for (const l of [this.lists.grassNear, this.lists.grassFar]) {
      const { a, b } = instances(l);
      const material = this.material(`life.${l.name}`, () => grassVertex(frame, {
        vid: vertexIndex, a, b, sway: this.swayNode, surf: t.surf, heights: t.heights, smp, clock: this.clock, leaves: uint(l.leaves), seg: uint(l.segments), shoot: float(s.leaves),
      }), grassFragment);
      this.group.add(indirectMesh(l, material));
    }

    const dune = species(marramCode, 'marram');
    const duneVertex = entry(dune.vertex, [PLANTS, dune.rest]);
    const duneFragment = shade(dune);
    for (const l of [this.lists.duneNear, this.lists.duneFar]) {
      const { a, b } = instances(l);
      const material = this.material(`life.${l.name}`, () => duneVertex(frame, {
        vid: vertexIndex, a, b, sway: this.swayNode, smp, clock: this.clock, leaves: uint(l.leaves), seg: uint(l.segments), counts: vec2(m.leaves, m.farLeaves),
      }), duneFragment);
      this.group.add(indirectMesh(l, material));
    }

    // Seaweed: a static list of fronds on the stones, in a buffer of our own so dispose() can free it.
    const frondData = options.rocks ? placeAlgae(options.rocks, { datum: this.datum, density: q.algae.density, fronds: q.algae.fronds }) : new Float32Array(0);
    this.fronds = frondData.length / FROND_FLOATS;
    if (this.fronds > 0) {
      const weed = species(algaeCode, 'algae');
      weed.rest = `const ALGAE_STRANDS = ${FROND_STRANDS}u;\n${weed.rest}`;
      const weedVertex = entry(weed.vertex, [PLANTS, weed.rest]);
      this.frondBuffer = device.createBuffer({ label: 'life.fronds', size: frondData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(this.frondBuffer, 0, frondData);
      const attribute = new StorageBufferAttribute(frondData, 4);
      backend.get(attribute).buffer = this.frondBuffer;
      const data = (storage(attribute as never, 'vec4', this.fronds * 3) as Tsl).toReadOnly();
      // The map of solids, read texel by texel: the fronds lie on the stones it holds.
      const solids = texture(wrapTexture(world.solids.texture, { filter: 'nearest' }));
      const i = instanceIndex.mul(3);
      const material = this.material('life.algae', () => weedVertex(frame, {
        vid: vertexIndex, a: data.element(i), b: data.element(i.add(1)), c: data.element(i.add(2)), sway: this.swayNode, felt: this.feltNode,
        surf: t.surf, foam: t.foam, heights: t.heights, solids, smp, clock: this.clock, seg: uint(q.algae.segments),
      }), shade(weed));
      const g = new InstancedBufferGeometry();
      g.setIndex(new BufferAttribute(fronds(FROND_STRANDS, q.algae.segments), 1));
      g.instanceCount = this.fronds;
      const mesh = new Mesh(g, material);
      mesh.name = 'life.algae';
      mesh.frustumCulled = false;
      this.group.add(mesh);
    }

    this.shadow = q.shadows ? this.shadowPass(grass.rest, dune.rest) : null;
  }

  /** A material whose WGSL vertex function returns LifeOut and whose fragment function takes its five columns. */
  private material(name: string, vertex: () => Tsl, fragment: (v: Tsl[]) => Tsl): NodeMaterial {
    const material = new NodeMaterial();
    material.name = name;
    material.side = DoubleSide;
    const v = [0, 1, 2, 3, 4].map((i) => varyingProperty('vec4', `life_v${i}`) as Tsl);
    material.vertexNode = Fn(() => {
      const out = vertex().toVar();
      v.forEach((x, i) => x.assign(out.get(`c${i}`)));
      return cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(out.get('c0').xyz, 1));
    })() as never;
    const out = fragment(v).toVar();
    material.fragmentNode = outputStruct(out.element(0), out.element(1)) as never;
    return material;
  }

  private shadowPass(grassRest: string, duneRest: string): NonNullable<Life['shadow']> {
    const device = this.device;
    const cascades = this.view.shadow.extents.map(() => new UniformStruct(device, 'LifeShadow', { viewProj: 'mat4x4f', clock: 'vec4f' }));
    const { seagrass: s, marram: m } = this.quality;
    const L = this.lists;
    // Leaves in the shadow map with half the segments. Seagrass only in the first cascade, every shoot as the one wide
    // strip of its far level, fading out towards the rim of the cascade. Marram leaf by leaf and in both cascades, the
    // dunes are seen from afar.
    const specs = [
      { list: L.grassNear, entry: 'vs_grass', slot: 4, cascades: 1, leaves: 1, counts: [s.leaves, 0] },
      { list: L.grassFar, entry: 'vs_grass', slot: 5, cascades: 1, leaves: 1, counts: [s.leaves, 0] },
      { list: L.duneNear, entry: 'vs_dune', slot: 6, cascades: 2, leaves: L.duneNear.leaves, counts: [m.leaves, m.farLeaves] },
      { list: L.duneFar, entry: 'vs_dune', slot: 7, cascades: 2, leaves: L.duneFar.leaves, counts: [m.leaves, m.farLeaves] },
    ];
    const params = specs.map(() => new UniformStruct(device, 'LifeList', { shape: 'vec4f' }));
    const code = `${cascades[0].wgsl}${params[0].wgsl}${PLANTS}\n${grassRest}\n${duneRest}\n${shadowCode}`;
    const module = compileModule(device, 'life.shadow', code);
    // One layout for both species, so the bind groups of the cascades serve both pipelines.
    const vertex = GPUShaderStage.VERTEX;
    const layouts = [
      device.createBindGroupLayout({ label: 'life.shadow.cascade', entries: [{ binding: 0, visibility: vertex, buffer: { type: 'uniform' } }] }),
      device.createBindGroupLayout({
        label: 'life.shadow.list', entries: [
          { binding: 0, visibility: vertex, buffer: { type: 'uniform' } }, { binding: 1, visibility: vertex, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: vertex, texture: { sampleType: 'float' } }, { binding: 3, visibility: vertex, sampler: { type: 'filtering' } },
          { binding: 4, visibility: vertex, texture: { sampleType: 'unfilterable-float' } }, { binding: 5, visibility: vertex, texture: { sampleType: 'unfilterable-float' } },
        ],
      }),
    ];
    const layout = device.createPipelineLayout({ label: 'life.shadow', bindGroupLayouts: layouts });
    const pipelines = new Map<string, GPURenderPipeline>();
    const pipeline = (entryPoint: string): GPURenderPipeline => {
      let p = pipelines.get(entryPoint);
      if (!p) {
        p = device.createRenderPipeline({
          label: `life.shadow.${entryPoint}`, layout, vertex: { module, entryPoint }, primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 1.6 },
        });
        pipelines.set(entryPoint, p);
      }
      return p;
    };
    const lists = specs.map(({ list, entry: point, slot, cascades: reach, leaves, counts }, i): ShadowList => {
      const segments = Math.max(2, Math.ceil(list.segments / 2));
      params[i].set({ shape: [leaves, segments, ...counts] }).flush();
      const indices = ribbons(leaves, segments);
      const padded = new Uint16Array(Math.ceil(indices.length / 2) * 2);
      padded.set(indices);
      const index = device.createBuffer({ label: `life.${list.name}.shadow`, size: padded.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(index, 0, padded);
      device.queue.writeBuffer(this.args, slot * 20, Uint32Array.of(indices.length));
      return { list, pipeline: pipeline(point), params: params[i], index, offset: slot * 20, cascades: reach, groups: [] };
    });
    const sun = this.view.shadow;
    return {
      cascades, lists, layout: layouts[1],
      cascadeGroups: cascades.map((p) => device.createBindGroup({ label: 'life.shadow', layout: layouts[0], entries: [{ binding: 0, resource: { buffer: p.buffer } }] })),
      views: sun.extents.map((_, c) => sun.texture.createView({ dimension: '2d', baseArrayLayer: c, arrayLayerCount: 1 })),
    };
  }

  /** Lean, places and shadows for this frame. Call after the sun shadow is drawn and before the scene is rendered. */
  encode(encoder: GPUCommandEncoder, profiler?: Profiler): void {
    const { world, view, quality: q } = this;
    const time = world.time;
    // After a jump in time (the warm-up, a test's advance) the plants take the state of the moment, as on the first frame.
    const reset = !this.started || Math.abs(time - this.last) > 0.25;
    const dt = reset ? 0 : Math.min(Math.max(time - this.last, 0), 0.05);

    // Lean: current and wind. The gust patches in the marram run at the wind's own speed, on the field's clock.
    const wind = world.waves.wind;
    const mip = Math.max(0, Math.min(5, Math.round(Math.log2(world.water.size / q.field))));
    this.drift += wind.speed * dt;
    this.fieldParams.set({
      size: q.field, dt, reset: reset ? 1 : 0, mip,
      wind: [Math.cos(wind.direction), Math.sin(wind.direction), wind.speed, world.waves.travel], drift: this.drift,
    }).flush();
    const fieldKey = this.sway.read.label;
    let fieldGroup = this.fieldGroups.get(fieldKey);
    if (!fieldGroup) {
      fieldGroup = this.k.field.group({
        F: this.fieldParams, flow: world.water.flow, surf: world.water.surface, swayIn: this.sway.read, motionIn: this.felt.read,
        swayOut: this.sway.write, motionOut: this.felt.write, linearClamp: this.linear,
      });
      this.fieldGroups.set(fieldKey, fieldGroup);
    }

    // Places: eye, view frustum, sun and levels of detail.
    const camera = view.camera;
    const eye = camera.position;
    this.frustum.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const e = this.frustum.elements;
    const row = (r: number): number[] => [e[r], e[4 + r], e[8 + r], e[12 + r]];
    const r0 = row(0), r1 = row(1), r3 = row(3);
    const planes: number[] = [];
    for (const [sign, r] of [[1, r0], [-1, r0], [1, r1], [-1, r1]] as [number, number[]][]) {
      const p = r3.map((x, i) => x + sign * r[i]);
      const len = Math.hypot(p[0], p[1], p[2]) || 1;
      planes.push(p[0] / len, p[1] / len, p[2] / len, p[3] / len);
    }
    const s = q.seagrass;
    const m = q.marram;
    const tiles = DOMAIN / TILE;
    const cells = Math.ceil(DOMAIN / m.cell);
    this.scatterParams.set({
      eye: [eye.x, eye.y, eye.z, 0], planes, sun: [view.sun.x, view.sun.y, view.sun.z, 0],
      grass: [Math.min(s.candidates, 512), TILE, this.datum, tiles], lod: [s.full, s.thin, s.near, s.band],
      reach: [s.reach, m.reach, m.near, m.band], dune: [m.cell, cells, 0, 0],
      caps: [this.lists.grassNear.cap, this.lists.grassFar.cap, this.lists.duneNear.cap, this.lists.duneFar.cap],
      clearing: this.clearing,
    }).flush();
    const heights = world.sand.height.read;
    let scatterGroups = this.scatterGroups.get(heights);
    if (!scatterGroups) {
      const r = {
        P: this.scatterParams, heights, origin: world.sand.origin, solids: world.solids.texture, counts: this.counts, args: this.args,
        grassNear: this.lists.grassNear.buffer, grassFar: this.lists.grassFar.buffer, duneNear: this.lists.duneNear.buffer, duneFar: this.lists.duneFar.buffer,
      };
      scatterGroups = [this.k.grass.group(r), this.k.dune.group(r), this.k.finish.group(r)];
      this.scatterGroups.set(heights, scatterGroups);
    }

    encoder.clearBuffer(this.counts);
    const pass = encoder.beginComputePass({ label: 'life', ...(profiler?.pass('life') as object) });
    this.k.field.dispatch(pass, fieldGroup, q.field, q.field);
    this.k.grass.dispatch(pass, scatterGroups[0], tiles * tiles * 64);
    this.k.dune.dispatch(pass, scatterGroups[1], cells * cells);
    this.k.finish.dispatch(pass, scatterGroups[2], 4);
    pass.end();
    this.sway.swap();
    this.felt.swap();
    this.swayNode.value = this.swaySides[this.sway.read === this.sway.a ? 0 : 1];
    this.feltNode.value = this.feltSides[this.felt.read === this.felt.a ? 0 : 1];
    const waves = world.waves.stats?.significantHeight ?? 0;
    this.clock.value.set(time, reset ? time : this.last, waves, 0);

    if (this.shadow && this.group.visible) this.drawShadows(encoder, time, waves, profiler);
    this.last = time;
    this.started = true;
  }

  private drawShadows(encoder: GPUCommandEncoder, time: number, waves: number, profiler?: Profiler): void {
    const sh = this.shadow!;
    const sun = this.view.shadow;
    const vp = new Matrix4();
    for (let c = 0; c < sh.cascades.length; c++) {
      vp.multiplyMatrices(UNBIAS, sun.matrices[c]);
      // One texel of this cascade: leaves thinner than that cast a whole texel, but only some of them.
      const texel = (2 * sun.extents[c]) / sun.size;
      sh.cascades[c].set({ viewProj: vp, clock: [time, waves, texel, c === 0 ? 1 : 0] }).flush();
    }
    const sway = this.sway.read;
    const sand = this.world.sand.height;
    const side = (sway === this.sway.a ? 0 : 1) + (sand.read === sand.a ? 0 : 2);
    for (let c = 0; c < sh.cascades.length; c++) {
      const pass = encoder.beginRenderPass({
        label: `life.shadow.${c}`, ...(profiler?.pass('life.shadow') as object), colorAttachments: [],
        depthStencilAttachment: { view: sh.views[c], depthLoadOp: 'load', depthStoreOp: 'store' },
      });
      for (const l of sh.lists) {
        if (c >= l.cascades) continue;
        let group = l.groups[side];
        if (!group) {
          group = this.device.createBindGroup({
            label: `life.shadow.${l.list.name}`, layout: sh.layout, entries: [
              { binding: 0, resource: { buffer: l.params.buffer } }, { binding: 1, resource: { buffer: l.list.buffer } },
              { binding: 2, resource: sway.createView() }, { binding: 3, resource: this.linear }, { binding: 4, resource: this.world.water.surface.createView() },
              { binding: 5, resource: sand.read.createView() },
            ],
          });
          l.groups[side] = group;
        }
        pass.setPipeline(l.pipeline);
        pass.setBindGroup(0, sh.cascadeGroups[c]);
        pass.setBindGroup(1, group);
        pass.setIndexBuffer(l.index, 'uint16');
        pass.drawIndexedIndirect(this.args, l.offset);
      }
      pass.end();
    }
  }

  /** The lean field, rgba16float: xy lean now, zw one frame ago; see field.wgsl. */
  get field(): GPUTexture { return this.sway.read; }

  /** The first `n` instances of a list as (x, y, z, seed, width, height, morph, spare). For labs and tests. */
  async sample(list: 'grassNear' | 'grassFar' | 'duneNear' | 'duneFar', n: number): Promise<Float32Array> {
    const l = this.lists[list];
    const size = Math.min(n, l.cap) * 32;
    const staging = this.device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = this.device.createCommandEncoder();
    encoder.copyBufferToBuffer(l.buffer, 0, staging, 0, size);
    this.device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = new Float32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return out;
  }

  /** Shoots and tussocks of the last frame: seagrass near and far, marram near and far. For labs and tests. */
  async read(): Promise<number[]> {
    const staging = this.device.createBuffer({ size: 80, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = this.device.createCommandEncoder();
    encoder.copyBufferToBuffer(this.args, 0, staging, 0, 80);
    this.device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const a = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    staging.destroy();
    return [1, 6, 11, 16].map((i) => a[i]);
  }

  dispose(): void {
    this.group.removeFromParent();
    this.group.traverse((o) => { const mesh = o as Mesh; if (mesh.isMesh) { mesh.geometry.dispose(); (mesh.material as NodeMaterial).dispose(); } });
    this.sway.destroy();
    this.felt.destroy();
    for (const l of Object.values(this.lists)) l.buffer.destroy();
    this.counts.destroy();
    this.args.destroy();
    this.frondBuffer?.destroy();
    this.fieldParams.buffer.destroy();
    this.scatterParams.buffer.destroy();
    if (this.shadow) {
      for (const c of this.shadow.cascades) c.buffer.destroy();
      for (const l of this.shadow.lists) { l.params.buffer.destroy(); l.index.destroy(); }
    }
  }
}
