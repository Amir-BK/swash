/**
 * The plants of a scene (Scene.flora): trees, shrubs, creepers and ferns, instanced. Grown offline by
 * tools/assets/flora.mjs (TreeGen Studio and Poly Haven); placed once at load on the scene's ground, which is baked
 * for that on the GPU (scene_flora), and drawn every frame with four levels of detail and a dithered fade between
 * them, as engines draw foliage. The farthest level is an octahedral impostor (Impostors.ts): one quad per plant,
 * baked from the full plant at load.
 *
 * All plants share one vertex buffer (read in the shader by vertex index, flora.wgsl), one index buffer and two
 * texture arrays, so all leaves are one material and all bark another; every plant and level of detail is one draw
 * of the instances that chose it this frame. The near ones also cast sun shadows: a raw pass into the cascades
 * of SunShadow, like the marram's (life/Life.ts).
 *
 *   const flora = await Flora.create(view, world, quality.flora);   // null for a scene without plants
 *   view.scene.add(flora.group); view.extras.push(flora);
 */
import {
  BufferAttribute, DoubleSide, DynamicDrawUsage, FrontSide, Frustum, Group, InstancedBufferGeometry, InstancedInterleavedBuffer, InterleavedBufferAttribute,
  Matrix4, Mesh, NodeMaterial, Quaternion, Sphere, StorageBufferAttribute, Vector3, Vector4, WebGPUCoordinateSystem, type CompressedTexture, type WebGPURenderer,
} from 'three/webgpu';
import { Fn, attribute, cameraProjectionMatrix, cameraViewMatrix, float, outputStruct, sampler, storage, struct, uint, uniform, varyingProperty, vec4, vertexIndex, wgslFn } from 'three/tsl';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { ZSTDDecoder } from 'three/addons/libs/zstddec.module.js';
import { DOMAIN, WORLD_WGSL, type Vec3 } from '../../app/contracts.ts';
import { compileModule, Kernel } from '../../gpu/kernel.ts';
import { downloadFloats } from '../../gpu/download.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { makeTexture, wrapTexture } from '../../gpu/textures.ts';
import { Frame } from '../../render/Frame.ts';
import type { View } from '../../render/View.ts';
import { fragCoord, library, split } from '../../render/wgsl.ts';
import noiseCode from '../../shaders/noise.wgsl?raw';
import type { World } from '../../sim/World.ts';
import { decodeBc7 } from '../rocks/bc7.ts';
import type { FloraField, Planting } from '../scenes/types.ts';
import floraCode from './flora.wgsl?raw';
import impostorCode from './impostor.wgsl?raw';
import { IMPOSTOR_MARGIN, Impostors } from './Impostors.ts';
import manifest from './manifest.json';
import plantCode from './plant.wgsl?raw';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tsl = any;

/** What scales with GPU power, per level in app/quality.ts. */
export interface FloraQuality {
  /** Factor on the distances at which plants change to coarser levels: lower is coarser sooner. */
  detail: number;
  /** Plants cast sun shadows (the cascades near the eye). */
  shadows: boolean;
  /** Share of the ground plants (creepers, ferns) that are drawn. */
  ground: number;
}

interface Species {
  id: string; layer: number; height: number; radius: number; centre: number[]; half: number[]; crown: number[];
  roughness: number; transmit: number; swing: number;
  lods: { factor: number; bark: { first: number; count: number }; leaf: { first: number; count: number }; triangles: number }[];
}

/** Floats per instance: foot xyz + scale, rotation quaternion, species + seed + dither band. */
const STRIDE = 12;
/**
 * Of view distance over plant height: where a plant goes to the next coarser level (before `detail`). The last
 * level is the impostor: at 11 times its height a plant's views of 128 texels are about as sharp as the picture
 * at 1080p (the sphere of a palm or a tamanu is about 1.5 times its height across).
 */
const SWITCH = [2.4, 6.5, 11];
/** The level drawn as an impostor. */
const IMPOSTOR = 3;
/** Beyond this ratio the plant is not drawn: only small ones get that far off. */
const GONE = 320;
/** Share of a switch over which the levels fade into each other. */
const FADE = 0.12;
/** The finest levels drawn into the sun's shadow cascades, near and wide; plants drawn coarser cast as drawn. */
const SHADOW_LEVEL = [1, 2];
/** Ground plants (no shadow, thinned by quality). */
const GROUND = new Set(['creeper', 'fern']);
/** Radius of the trunk near the ground at scale 1, metres, for the plants one cannot walk through. */
const TRUNK: Record<string, number> = { palm_a: 0.16, palm_b: 0.16, tamanu: 0.3, hibiscus: 0.12, seagrape: 0.1, pandanus: 0.12 };

const FloraOut = struct({ c0: 'vec4', c1: 'vec4', c2: 'vec4', c3: 'vec4', c4: 'vec4', c5: 'vec4' } as never, 'FloraOut');
const FloraImpostorOut = struct({ c0: 'vec4', c1: 'vec4', c2: 'vec4', c3: 'vec4', c4: 'vec4', c5: 'vec4', c6: 'vec4', c7: 'vec4', c8: 'vec4' } as never, 'FloraImpostorOut');

/** Bilinear reads of the baked scene_flora. */
class Field implements FloraField {
  constructor(private readonly data: Float32Array, private readonly n: number, private readonly centre: [number, number], private readonly size: number) {}
  at(x: number, z: number): [number, number, number, number] {
    const { n, data } = this;
    const u = ((x - this.centre[0]) / this.size + 0.5) * n - 0.5;
    const v = ((z - this.centre[1]) / this.size + 0.5) * n - 0.5;
    if (u < 0 || v < 0 || u >= n - 1 || v >= n - 1) return [0, 0, 0, 0];
    const i = Math.floor(u);
    const j = Math.floor(v);
    const fu = u - i;
    const fv = v - j;
    const out: [number, number, number, number] = [0, 0, 0, 0];
    for (let c = 0; c < 4; c++) {
      const a = data[(j * n + i) * 4 + c];
      const b = data[(j * n + i + 1) * 4 + c];
      const d = data[((j + 1) * n + i) * 4 + c];
      const e = data[((j + 1) * n + i + 1) * 4 + c];
      out[c] = (a * (1 - fu) + b * fu) * (1 - fv) + (d * (1 - fu) + e * fu) * fv;
    }
    return out;
  }
}

/** Bakes scene_flora over the scene's planting square and reads it back: 512 texels a side. */
async function bake(device: GPUDevice, world: World): Promise<Field> {
  const spec = world.scene.flora!;
  const n = 512;
  const out = makeTexture(device, { label: 'flora.field', width: n, format: 'rgba32float' });
  const kernel = new Kernel(device, {
    label: 'flora.field',
    code: `${WORLD_WGSL}
${noiseCode}
${world.scene.terrain}
@group(0) @binding(0) var fieldOut: texture_storage_2d<rgba32float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= vec2u(${n}u))) { return; }
  let xz = vec2f(${spec.centre[0].toFixed(1)}, ${spec.centre[1].toFixed(1)}) + ((vec2f(id.xy) + 0.5) / ${n}.0 - 0.5) * ${spec.size.toFixed(1)};
  textureStore(fieldOut, id.xy, scene_flora(xz));
}`,
  });
  // Compiled on the side, see gpu/kernel.ts.
  await kernel.ready;
  const encoder = device.createCommandEncoder({ label: 'flora.field' });
  const pass = encoder.beginComputePass({ label: 'flora.field' });
  kernel.dispatch(pass, kernel.group({ fieldOut: out }), n, n);
  pass.end();
  device.queue.submit([encoder.finish()]);
  const data = await downloadFloats(device, out, 4);
  out.destroy();
  return new Field(data, n, spec.centre, spec.size);
}

/** A KTX2 array of BC7 blocks as a raw texture; unpacked to RGBA8 without the top level where the chip lacks BC. */
async function arrayTexture(device: GPUDevice, loader: KTX2Loader, url: string, srgb: boolean, native: boolean): Promise<GPUTexture> {
  const file = await (await fetch(url)).arrayBuffer();
  const t = await new Promise<CompressedTexture>((done, fail) => loader.parse(file, done as never, fail));
  const levels = t.mipmaps as unknown as { data: Uint8Array; width: number; height: number }[];
  // The loader keeps the layers of a level in one block of data (and forgets their number for raw formats).
  const layers = Math.round(levels[0].data.byteLength / (Math.ceil(levels[0].width / 4) * Math.ceil(levels[0].height / 4) * 16));
  const use = native ? levels : levels.slice(1);
  const format: GPUTextureFormat = native ? (srgb ? 'bc7-rgba-unorm-srgb' : 'bc7-rgba-unorm') : (srgb ? 'rgba8unorm-srgb' : 'rgba8unorm');
  const tex = device.createTexture({
    label: url.split('/').pop(), format, size: [use[0].width, use[0].height, layers], mipLevelCount: use.length,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  use.forEach((l, mip) => {
    const bw = Math.ceil(l.width / 4);
    const bh = Math.ceil(l.height / 4);
    if (native) {
      device.queue.writeTexture({ texture: tex, mipLevel: mip }, l.data, { bytesPerRow: bw * 16, rowsPerImage: bh }, [bw * 4, bh * 4, layers]);
      return;
    }
    const per = bw * bh * 16;
    for (let k = 0; k < layers; k++) {
      const rgba = decodeBc7(l.data.subarray(k * per, (k + 1) * per), l.width, l.height);
      device.queue.writeTexture({ texture: tex, mipLevel: mip, origin: [0, 0, k] }, rgba, { bytesPerRow: l.width * 4, rowsPerImage: l.height }, [l.width, l.height, 1]);
    }
  });
  t.dispose();
  return tex;
}

interface List {
  species: number;
  level: number;
  cap: number;
  count: number;
  data: InstancedInterleavedBuffer;
  meshes: Mesh[];
}

export class Flora {
  readonly group = new Group();
  /** Every plant as placed. */
  readonly plantings: Planting[];
  private readonly species: Species[];
  /** Per planting: species index, foot + scale, rotation, seed, centre of the bounds and radius, level this frame. */
  private readonly items: { s: number; a: number[]; b: number[]; seed: number; centre: Vector3; radius: number; height: number; level: number }[];
  private readonly lists: List[][];
  private readonly clock = uniform(new Vector4()) as unknown as { value: Vector4 };
  private readonly wind = uniform(new Vector4()) as unknown as { value: Vector4 };
  /** The camera's right, for the impostors' quads. */
  private readonly right = uniform(new Vector4(1, 0, 0, 0)) as unknown as { value: Vector4 };
  private readonly impostors: Impostors;
  /** All plants' indices, for the shadow pass. */
  private readonly index: GPUBuffer;
  private readonly frustum = new Frustum();
  private readonly matrix = new Matrix4();
  private readonly sphere = new Sphere();
  /** For labs: draw every plant at this level (the last is the impostor) instead of by distance. */
  force: number | null = null;
  private last = 0;
  private started = false;
  private readonly shadow: {
    cascades: UniformStruct<any>[]; cascadeGroups: GPUBindGroup[]; group: GPUBindGroup; views: GPUTextureView[];
    bark: GPURenderPipeline; leaf: GPURenderPipeline; impostor: GPURenderPipeline; casters: GPUBuffer; cpu: Float32Array; cap: number;
  } | null;
  private readonly buffers: GPUBuffer[] = [];
  private readonly textures: GPUTexture[] = [];

  static async create(view: View, world: World, quality: FloraQuality): Promise<Flora | null> {
    const spec = world.scene.flora;
    if (!spec) return null;
    const device = world.device;
    const renderer = view.renderer as WebGPURenderer;
    const base = `${import.meta.env.BASE_URL}assets/flora/`;
    const loader = new KTX2Loader().detectSupport(renderer);
    const native = renderer.hasFeature('texture-compression-bc');
    const zstd = new ZSTDDecoder();
    const [field, blob, leaves, bark, normals] = await Promise.all([
      bake(device, world),
      (async () => {
        const packed = new Uint8Array(await (await fetch(`${base}flora.bin.zst`)).arrayBuffer());
        await zstd.init();
        return zstd.decode(packed, manifest.bytes);
      })(),
      arrayTexture(device, loader, `${base}leaves.ktx2`, true, native),
      arrayTexture(device, loader, `${base}bark.ktx2`, true, native),
      arrayTexture(device, loader, `${base}bark-normal.ktx2`, false, native),
    ]);
    loader.dispose();
    const plantings = spec.plant(field);
    return new Flora(view, world, quality, plantings, blob, [leaves, bark, normals]);
  }

  private constructor(private readonly view: View, private readonly world: World, readonly quality: FloraQuality, plantings: Planting[],
    blob: Uint8Array, [leafMaps, barkMaps, barkNormals]: GPUTexture[]) {
    const device = world.device;
    this.textures.push(leafMaps, barkMaps, barkNormals);
    this.species = manifest.species as Species[];
    const byId = new Map(this.species.map((s, i) => [s.id, i]));
    // Ground plants thinned by quality, the same ones always (by their place).
    this.plantings = plantings.filter((p) => byId.has(p.kind) && (!GROUND.has(p.kind) || hash(p.x, p.z) < quality.ground));

    // Geometry: one storage buffer of vertices for the materials and the shadow pass, one index buffer each.
    const words = new Uint32Array(blob.buffer, blob.byteOffset, manifest.vertices * 6);
    const indices = new Uint32Array(blob.buffer.slice(blob.byteOffset + manifest.vertices * 24, blob.byteOffset + manifest.vertices * 24 + manifest.indices * 4));
    const backend = (view.renderer as unknown as { backend: { get(x: object): { buffer?: GPUBuffer } } }).backend;
    const vertexBuffer = device.createBuffer({ label: 'flora.vertices', size: words.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(vertexBuffer, 0, words);
    const vertexAttribute = new StorageBufferAttribute(new Uint32Array(8), 2);
    backend.get(vertexAttribute).buffer = vertexBuffer;
    // Species table: centre + height, half + layer, crown, look + radius of the impostor views.
    const views = this.species.map((s) => sphereOf(words, indices, s) * IMPOSTOR_MARGIN);
    const table = new Float32Array(this.species.length * 16);
    this.species.forEach((s, i) => table.set([...s.centre, s.height, ...s.half, s.layer, ...s.crown, s.roughness, s.transmit, s.swing, views[i]], i * 16));
    const tableBuffer = device.createBuffer({ label: 'flora.species', size: table.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(tableBuffer, 0, table);
    const tableAttribute = new StorageBufferAttribute(new Float32Array(table.length), 4);
    backend.get(tableAttribute).buffer = tableBuffer;
    const indexBuffer = device.createBuffer({ label: 'flora.index', size: indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(indexBuffer, 0, indices);
    this.buffers.push(vertexBuffer, tableBuffer, indexBuffer);
    const index = new BufferAttribute(indices, 1);
    this.impostors = new Impostors(device, {
      // From the level the impostor takes over from, so the hand-over does not show: it has the thinned crown and the
      // few branches that far trees are drawn with (the full plant's fine twigs, lit by the sun in a view without
      // the crown's shadow, drew pale worms through the crowns).
      plants: this.species.map((s, i) => ({ species: i, layer: s.layer, centre: s.centre, bark: s.lods[IMPOSTOR - 1].bark, leaf: s.lods[IMPOSTOR - 1].leaf, radius: views[i] })),
      vertices: vertexBuffer, table: tableBuffer, indices: indexBuffer, leafMaps, barkMaps,
    });

    // Plantings as instances.
    this.items = this.plantings.map((p, i) => {
      const s = byId.get(p.kind)!;
      const sp = this.species[s];
      const yaw = new Matrix4().makeRotationY(p.yaw);
      const lean = new Matrix4().makeRotationAxis(new Vector3(-Math.sin(p.towards ?? 0), 0, Math.cos(p.towards ?? 0)), -(p.lean ?? 0));
      const m = lean.multiply(yaw);
      const q = new Quaternion().setFromRotationMatrix(m);
      // Sunk in a little, so a foot on a slope does not hang in the air.
      const foot = [p.x, p.y - 0.12 * p.scale, p.z];
      const centre = new Vector3(0, sp.height * p.scale * 0.5, 0).applyMatrix4(m).add(new Vector3(...foot));
      return { s, a: [...foot, p.scale], b: [q.x, q.y, q.z, q.w], seed: hash(i * 0.37, p.x + p.z), centre, radius: sp.radius * p.scale, height: sp.height * p.scale, level: 0 };
    });
    // Where the crowns stand, for the water's mirror: behind the trees in front it marches through the wood (render/FarMap.ts).
    view.farMap.plant(this.items.filter((it) => !GROUND.has(this.species[it.s].id)).map((it) => {
      const sp = this.species[it.s];
      const scale = it.a[3];
      const at = new Vector3(sp.crown[0], sp.crown[1], sp.crown[2]).multiplyScalar(scale).applyQuaternion(new Quaternion(...it.b)).add(new Vector3(it.a[0], it.a[1], it.a[2]));
      return { x: at.x, y: at.y, z: at.z, r: sp.crown[3] * scale };
    }));

    // Materials: one for all leaves, one for all bark.
    const frame = view.frame;
    const libs = [...view.surfaces.base, plantCode, impostorCode];
    const entries = ['flora_main', 'flora_leaf_fragment', 'flora_bark_fragment', 'flora_impostor_main', 'flora_impostor_fragment'];
    const rest = entries.reduce((code, name) => split(code, name).rest, floraCode);
    const entry = (code: string): ((args: Record<string, unknown>) => Tsl) => {
      const fn = wgslFn(code.replace('(', '(frame_: vec4<f32>, '), [library(Frame.wgsl), FloraOut, FloraImpostorOut, ...libs.map(library), library(rest)] as never) as unknown as (args: object) => Tsl;
      return (args) => fn({ frame_: frame.node.element(0 as never), ...args });
    };
    const main = entry(split(floraCode, 'flora_main').fn);
    const leafFragment = entry(split(floraCode, 'flora_leaf_fragment').fn);
    const barkFragment = entry(split(floraCode, 'flora_bark_fragment').fn);
    const impostorMain = entry(split(floraCode, 'flora_impostor_main').fn);
    const impostorFragment = entry(split(floraCode, 'flora_impostor_fragment').fn);
    const verts = (storage(vertexAttribute as never, 'uvec2', manifest.vertices * 3) as Tsl).toReadOnly();
    const species = (storage(tableAttribute as never, 'vec4', this.species.length * 4) as Tsl).toReadOnly();
    const surfaceNode = (x: GPUTexture, opts: Parameters<typeof wrapTexture>[1] = {}) => view.surfaces.tex(wrapTexture(x, opts));
    const shadowNode = view.surfaces.nodes.find((x) => (x.value as unknown as { sourceTexture: GPUTexture }).sourceTexture === view.shadow.texture);
    const skyNode = view.surfaces.nodes.find((x) => (x.value as unknown as { sourceTexture: GPUTexture }).sourceTexture === view.sky.reflection);
    if (!shadowNode || !skyNode) throw new Error('flora: the view has no shadow or sky node');
    const leafNode = surfaceNode(leafMaps, { anisotropy: 4 });
    const barkNode = surfaceNode(barkMaps, { wrap: 'repeat', anisotropy: 8 });
    const normalNode = surfaceNode(barkNormals, { wrap: 'repeat', anisotropy: 8 });
    const smp = sampler(skyNode as never);
    const material = (leaf: boolean): NodeMaterial => {
      const m = new NodeMaterial();
      m.name = leaf ? 'flora.leaf' : 'flora.bark';
      m.side = leaf ? DoubleSide : FrontSide;
      const v = [0, 1, 2, 3, 4, 5].map((i) => varyingProperty('vec4', `flora_v${i}`) as Tsl);
      const a = attribute('iA', 'vec4') as Tsl;
      const b = attribute('iB', 'vec4') as Tsl;
      const c = attribute('iC', 'vec4') as Tsl;
      m.vertexNode = Fn(() => {
        const sp = uint(c.x).mul(4);
        const vid = vertexIndex.mul(3);
        const out = main({
          w0: verts.element(vid), w1: verts.element(vid.add(1)), w2: verts.element(vid.add(2)),
          s0: species.element(sp), s1: species.element(sp.add(1)), s2: species.element(sp.add(2)), s3: species.element(sp.add(3)),
          a, b, c, wind: this.wind, clock: this.clock, leaf: float(leaf ? 1 : 0),
        }).toVar();
        v.forEach((x, i) => x.assign(out.get(`c${i}`)));
        return cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(out.get('c0').xyz, 1));
      })() as never;
      const args = { v0: v[0], v1: v[1], v2: v[2], v3: v[3], v4: v[4], v5: v[5], shadowMap: shadowNode, skyMap: skyNode, smp, pixel: fragCoord };
      const out = (leaf
        ? leafFragment({ ...args, maps: leafNode, mapSmp: sampler(leafNode) })
        : barkFragment({ ...args, maps: barkNode, normals: normalNode, mapSmp: sampler(barkNode) })).toVar();
      m.fragmentNode = outputStruct(out.element(0), out.element(1)) as never;
      return m;
    };
    const leafMaterial = material(true);
    const barkMaterial = material(false);
    const impostorAlbedo = surfaceNode(this.impostors.albedo);
    const impostorData = surfaceNode(this.impostors.data);
    const impostorLeaf = surfaceNode(this.impostors.leaf);
    const impostorMaterial = (() => {
      const m = new NodeMaterial();
      m.name = 'flora.impostor';
      m.side = DoubleSide;
      const v = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => varyingProperty('vec4', `flora_i${i}`) as Tsl);
      const a = attribute('iA', 'vec4') as Tsl;
      const b = attribute('iB', 'vec4') as Tsl;
      const c = attribute('iC', 'vec4') as Tsl;
      m.vertexNode = Fn(() => {
        const sp = uint(c.x).mul(4);
        const out = impostorMain({
          s0: species.element(sp), s1: species.element(sp.add(1)), s2: species.element(sp.add(2)), s3: species.element(sp.add(3)),
          a, b, c, wind: this.wind, clock: this.clock, right: this.right, corner: vertexIndex,
        }).toVar();
        v.forEach((x, i) => x.assign(out.get(`c${i}`)));
        return cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(out.get('c0').xyz, 1));
      })() as never;
      const out = impostorFragment({
        ...Object.fromEntries(v.map((x, i) => [`v${i}`, x])), albedoMap: impostorAlbedo, dataMap: impostorData, leafMap: impostorLeaf, mapSmp: sampler(impostorAlbedo),
        shadowMap: shadowNode, skyMap: skyNode, smp, pixel: fragCoord,
      }).toVar();
      m.fragmentNode = outputStruct(out.element(0), out.element(1)) as never;
      return m;
    })();
    const quad = new BufferAttribute(new Uint32Array([0, 1, 2, 2, 1, 3]), 1);

    // One list of instances per plant and level, shared by its bark and leaf draws.
    const counts = new Map<number, number>();
    for (const it of this.items) counts.set(it.s, (counts.get(it.s) ?? 0) + 1);
    this.lists = this.species.map((sp, s) => sp.lods.map((lod, level): List => {
      const cap = Math.max(1, counts.get(s) ?? 0);
      const data = new InstancedInterleavedBuffer(new Float32Array(cap * STRIDE), STRIDE);
      data.setUsage(DynamicDrawUsage);
      const meshes: Mesh[] = [];
      const parts = level === IMPOSTOR
        ? [['impostor', { first: 0, count: 6 }, impostorMaterial, quad] as const]
        : ([['bark', lod.bark, barkMaterial, index], ['leaf', lod.leaf, leafMaterial, index]] as const);
      for (const [part, range, mat, idx] of parts) {
        if (!range.count || !counts.get(s)) continue;
        const g = new InstancedBufferGeometry();
        g.setIndex(idx);
        g.setDrawRange(range.first, range.count);
        g.setAttribute('iA', new InterleavedBufferAttribute(data, 4, 0));
        g.setAttribute('iB', new InterleavedBufferAttribute(data, 4, 4));
        g.setAttribute('iC', new InterleavedBufferAttribute(data, 4, 8));
        g.instanceCount = 0;
        const mesh = new Mesh(g, mat);
        mesh.name = `flora.${sp.id}.${level}.${part}`;
        mesh.frustumCulled = false;
        mesh.visible = false;
        this.group.add(mesh);
        meshes.push(mesh);
      }
      return { species: s, level, cap, count: 0, data, meshes };
    }));

    this.shadow = quality.shadows ? this.shadowPass(vertexBuffer, tableBuffer, leafMaps) : null;
    this.index = indexBuffer;
  }

  private shadowPass(vertices: GPUBuffer, table: GPUBuffer, leafMaps: GPUTexture): NonNullable<Flora['shadow']> {
    const device = this.world.device;
    const sun = this.view.shadow;
    const cascades = sun.extents.map(() => new UniformStruct(device, 'FloraShadow', { viewProj: 'mat4x4f', clock: 'vec4f', wind: 'vec4f', sun: 'vec4f' }));
    const code = `${cascades[0].wgsl}${plantCode}${impostorCode}
@group(0) @binding(0) var<uniform> C: FloraShadow;
@group(1) @binding(0) var<storage, read> verts: array<vec2<u32>>;
@group(1) @binding(1) var<storage, read> species: array<vec4f>;
@group(1) @binding(2) var<storage, read> casters: array<vec4f>;
@group(1) @binding(3) var maps: texture_2d_array<f32>;
@group(1) @binding(4) var smp: sampler;
@group(1) @binding(5) var impostors: texture_2d_array<f32>;
@group(1) @binding(6) var impostorData: texture_2d_array<f32>;
struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) @interpolate(flat) layer: i32 }
fn place(vi: u32, ii: u32, leaf: f32) -> Out {
  let a = casters[ii * 3u];
  let b = casters[ii * 3u + 1u];
  let c = casters[ii * 3u + 2u];
  let sp = u32(c.x) * 4u;
  let v = flora_vertex(verts[vi * 3u], verts[vi * 3u + 1u], verts[vi * 3u + 2u], species[sp], species[sp + 1u], species[sp + 2u], species[sp + 3u], a, b, c, C.wind, C.clock.x, leaf);
  var o: Out;
  o.pos = C.viewProj * vec4f(v.p, 1.0);
  o.uv = v.uv;
  o.layer = i32(species[sp + 1u].w + 0.5);
  return o;
}
@vertex fn vs_bark(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> @builtin(position) vec4f { return place(vi, ii, 0.0).pos; }
@vertex fn vs_leaf(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Out { return place(vi, ii, 1.0); }
@fragment fn fs_leaf(i: Out) { if (textureSample(maps, smp, i.uv, i.layer).a < 0.5) { discard; } }
// A far plant casts as its impostor: one quad facing the sun, the frame nearest to the sun's view. Every texel goes
// to the depth that view holds (pixel depth offset), so the crown shades itself as a body and not as a flat card
// through its middle, which drew blotches of light and shade across the far crowns.
struct ImpOut { @builtin(position) pos: vec4f, @location(0) uv: vec4f, @location(1) @interpolate(flat) layer: i32, @location(2) @interpolate(flat) depth: vec2f }
@vertex fn vs_impostor(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> ImpOut {
  let a = casters[ii * 3u];
  let b = casters[ii * 3u + 1u];
  let sp = u32(casters[ii * 3u + 2u].x) * 4u;
  let s0 = species[sp];
  let radius = species[sp + 3u].w;
  let corner = array<u32, 6>(0u, 1u, 2u, 2u, 1u, 3u)[vi];
  let centre = a.xyz + flora_turn(b, s0.xyz * a.w);
  let p = imp_corner(centre, C.sun.xyz, vec3f(0.0), radius * a.w, corner);
  let id = imp_nearest(flora_unturn(b, C.sun.xyz));
  var o: ImpOut;
  o.pos = C.viewProj * vec4f(p, 1.0);
  let local = imp_local(flora_unturn(b, p - centre) / a.w, imp_basis(imp_dir(imp_cell(id))), radius);
  o.uv = vec4f(imp_atlas(id, local), local);
  o.layer = i32(species[sp + 1u].w + 0.5);
  // Depth per metre towards the sun, and the radius of the view in metres.
  o.depth = vec2f((C.viewProj * vec4f(p + C.sun.xyz, 1.0)).z - o.pos.z, radius * a.w);
  return o;
}
@fragment fn fs_impostor(i: ImpOut) -> @builtin(frag_depth) f32 {
  let inside = all(i.uv.zw >= vec2f(0.0)) && all(i.uv.zw <= vec2f(1.0));
  let z = textureSampleLevel(impostorData, smp, i.uv.xy, i.layer, 0.0).w;
  // Coverage dithered over the texels, as the view dithers it: the filtered lookup of the shadow turns it into the
  // light a far crown lets through instead of a solid blot.
  let grain = fract(52.9829189 * fract(dot(i.pos.xy, vec2f(0.06711056, 0.00583715))));
  if (!inside || textureSampleLevel(impostors, smp, i.uv.xy, i.layer, 0.0).a <= grain) { discard; }
  return i.pos.z + i.depth.x * i.depth.y * (1.0 - 2.0 * z);
}`;
    const module = compileModule(device, 'flora.shadow', code);
    const vis = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const layouts = [
      device.createBindGroupLayout({ label: 'flora.shadow.cascade', entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } }] }),
      device.createBindGroupLayout({
        label: 'flora.shadow.plants', entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
          { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
          { binding: 3, visibility: vis, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 4, visibility: vis, sampler: { type: 'filtering' } },
          { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        ],
      }),
    ];
    const layout = device.createPipelineLayout({ label: 'flora.shadow', bindGroupLayouts: layouts });
    const depthStencil: GPUDepthStencilState = { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 1.6 };
    const bark = device.createRenderPipeline({ label: 'flora.shadow.bark', layout, vertex: { module, entryPoint: 'vs_bark' }, primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil });
    const leaf = device.createRenderPipeline({
      label: 'flora.shadow.leaf', layout, vertex: { module, entryPoint: 'vs_leaf' }, fragment: { module, entryPoint: 'fs_leaf', targets: [] },
      primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil,
    });
    const impostor = device.createRenderPipeline({
      label: 'flora.shadow.impostor', layout, vertex: { module, entryPoint: 'vs_impostor' }, fragment: { module, entryPoint: 'fs_impostor', targets: [] },
      primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil,
    });
    // Room for every plant in both cascades.
    const cap = Math.max(1, this.items.length * sun.extents.length);
    const casters = device.createBuffer({ label: 'flora.shadow.casters', size: cap * STRIDE * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.buffers.push(casters);
    const smp = device.createSampler({ label: 'flora.shadow', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
    const group = device.createBindGroup({
      label: 'flora.shadow', layout: layouts[1], entries: [
        { binding: 0, resource: { buffer: vertices } }, { binding: 1, resource: { buffer: table } }, { binding: 2, resource: { buffer: casters } },
        { binding: 3, resource: leafMaps.createView({ dimension: '2d-array' }) }, { binding: 4, resource: smp },
        { binding: 5, resource: this.impostors.albedo.createView({ dimension: '2d-array' }) },
        { binding: 6, resource: this.impostors.data.createView({ dimension: '2d-array' }) },
      ],
    });
    return {
      cascades, group, bark, leaf, impostor, casters, cpu: new Float32Array(cap * STRIDE), cap,
      cascadeGroups: cascades.map((p) => device.createBindGroup({ label: 'flora.shadow.cascade', layout: layouts[0], entries: [{ binding: 0, resource: { buffer: p.buffer } }] })),
      views: sun.extents.map((_, c) => sun.texture.createView({ dimension: '2d', baseArrayLayer: c, arrayLayerCount: 1 })),
    };
  }

  /** Levels of detail and the shadows of this frame. Call after the sun shadow is drawn and before the scene is rendered. */
  encode(encoder: GPUCommandEncoder, profiler?: Profiler): void {
    const { world, view } = this;
    const time = world.time;
    const reset = !this.started || Math.abs(time - this.last) > 0.25;
    this.clock.value.set(time, reset ? time : this.last, 0, 0);
    // TreeGen's strength 0..2: about 0.4 in a light breeze of 3 m/s, 1 in a fresh one of 8 m/s.
    const w = world.waves.wind;
    this.wind.value.set(Math.cos(w.direction), Math.sin(w.direction), Math.min(2, w.speed / 8), 0);
    this.last = time;
    this.started = true;
    if (!this.group.visible) return;

    const camera = view.camera;
    const eye = camera.position;
    const m = camera.matrixWorld.elements;
    this.right.value.set(m[0], m[1], m[2], 0);
    this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.matrix, WebGPUCoordinateSystem, true);
    // Wider views need coarser levels sooner, as a plant covers fewer pixels: against a 60 degree lens.
    const zoom = Math.tan(Math.PI / 6) / Math.tan((camera.fov * Math.PI) / 360);
    const detail = this.quality.detail * zoom;
    for (const row of this.lists) for (const l of row) l.count = 0;
    const put = (l: List, it: Flora['items'][number], from: number, to: number) => {
      const o = l.count++ * STRIDE;
      const d = l.data.array as Float32Array;
      d.set(it.a, o);
      d.set(it.b, o + 4);
      d[o + 8] = it.s; d[o + 9] = it.seed; d[o + 10] = from; d[o + 11] = to;
    };
    for (const it of this.items) {
      const ratio = Math.max(it.centre.distanceTo(eye) - it.radius * 0.5, 0.1) / Math.max(it.height, 0.3) / detail;
      const row = this.lists[it.s];
      let level = 0;
      while (level < SWITCH.length && ratio > SWITCH[level] * (1 + FADE / 2)) level++;
      level = Math.min(this.force ?? level, row.length - 1);
      // Also for the plants out of sight: their shadows may fall into it.
      it.level = level;
      if (ratio > GONE) continue;
      this.sphere.center.copy(it.centre);
      this.sphere.radius = it.radius;
      if (!this.frustum.intersectsSphere(this.sphere)) continue;
      // Fade out the last level before the plant goes.
      const gone = Math.min(1, Math.max(0, (ratio - GONE * (1 - FADE * 2)) / (GONE * FADE * 2)));
      const s = level < SWITCH.length ? SWITCH[level] : Infinity;
      const t = (ratio - s * (1 - FADE / 2)) / (s * FADE);
      if (t > 0 && t < 1 && level + 1 < row.length) {
        put(row[level], it, t, 1);
        put(row[level + 1], it, 0, t);
      } else {
        put(row[level], it, gone, 1);
      }
    }
    for (const row of this.lists) for (const l of row) {
      for (const m of l.meshes) { m.visible = l.count > 0; (m.geometry as InstancedBufferGeometry).instanceCount = l.count; }
      if (!l.count) continue;
      l.data.clearUpdateRanges();
      l.data.addUpdateRange(0, l.count * STRIDE);
      l.data.needsUpdate = true;
    }
    if (this.shadow) this.drawShadows(encoder, time, profiler);
  }

  private drawShadows(encoder: GPUCommandEncoder, time: number, profiler?: Profiler): void {
    const sh = this.shadow!;
    const sun = this.view.shadow;
    const unbias = new Matrix4().set(2, 0, 0, -1, 0, -2, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1);
    const p = new Vector3();
    const toSun = this.view.sun;
    const levels = SWITCH.length + 1;
    // Casters of each cascade, grouped by plant and level: [cascade][species * levels + level] -> instances.
    const buckets = sun.extents.map(() => Array.from({ length: this.species.length * levels }, () => [] as number[]));
    for (let c = 0; c < sun.extents.length; c++) {
      const vp = new Matrix4().multiplyMatrices(unbias, sun.matrices[c]);
      sh.cascades[c].set({ viewProj: vp, clock: [time, 0, 0, 0], wind: this.wind.value.toArray(), sun: [toSun.x, toSun.y, toSun.z, 0] }).flush();
      const m = sun.matrices[c];
      const per = 0.5 / sun.extents[c];
      this.items.forEach((it, i) => {
        if (GROUND.has(this.species[it.s].id)) return;
        p.copy(it.centre).applyMatrix4(m);
        const r = it.radius * per + 0.002;
        if (Math.abs(p.x - 0.5) > 0.5 + r || Math.abs(p.y - 0.5) > 0.5 + r) return;
        // As coarse as the plant is drawn, but no finer than the cascade needs.
        buckets[c][it.s * levels + Math.max(SHADOW_LEVEL[c], it.level)].push(i);
      });
    }
    const draws: { first: number; count: number }[][] = [];
    let n = 0;
    for (const row of buckets) {
      draws.push(row.map((list) => {
        const first = n;
        for (const i of list) {
          if (n >= sh.cap) break;
          const it = this.items[i];
          sh.cpu.set(it.a, n * STRIDE);
          sh.cpu.set(it.b, n * STRIDE + 4);
          sh.cpu.set([it.s, it.seed, 0, 1], n * STRIDE + 8);
          n++;
        }
        return { first, count: n - first };
      }));
    }
    if (n) this.world.device.queue.writeBuffer(sh.casters, 0, sh.cpu, 0, n * STRIDE);
    for (let c = 0; c < sun.extents.length; c++) {
      if (!draws[c].some((d) => d.count)) continue;
      const pass = encoder.beginRenderPass({
        label: `flora.shadow.${c}`, ...(profiler?.pass('flora.shadow') as object), colorAttachments: [],
        depthStencilAttachment: { view: sh.views[c], depthLoadOp: 'load', depthStoreOp: 'store' },
      });
      pass.setBindGroup(0, sh.cascadeGroups[c]);
      pass.setBindGroup(1, sh.group);
      pass.setIndexBuffer(this.index, 'uint32');
      for (const part of ['bark', 'leaf'] as const) {
        pass.setPipeline(part === 'bark' ? sh.bark : sh.leaf);
        draws[c].forEach((d, k) => {
          const level = k % levels;
          if (!d.count || level === IMPOSTOR) return;
          const r = this.species[Math.floor(k / levels)].lods[level][part];
          if (r.count) pass.drawIndexed(r.count, d.count, r.first, 0, d.first);
        });
      }
      pass.setPipeline(sh.impostor);
      draws[c].forEach((d, k) => { if (d.count && k % levels === IMPOSTOR) pass.draw(6, d.count, 0, d.first); });
      pass.end();
    }
  }

  /**
   * The trunks that stand where the visitor walks (on the simulated square and just beyond its rim), as capsules
   * from the foot up past head height along the lean, for the physics: else one walked through a palm.
   */
  trunks(): { a: Vec3; b: Vec3; radius: number }[] {
    const out: { a: Vec3; b: Vec3; radius: number }[] = [];
    const reach = DOMAIN / 2 + 1;
    for (const p of this.plantings) {
      const r = TRUNK[p.kind];
      if (!r || Math.max(Math.abs(p.x), Math.abs(p.z)) > reach) continue;
      const species = this.species.find((s) => s.id === p.kind);
      if (!species) continue;
      // The lean of Flora's instance matrix turns the trunk towards (cos towards, sin towards).
      const lean = p.lean ?? 0, towards = p.towards ?? 0;
      const up = { x: Math.cos(towards) * Math.sin(lean), y: Math.cos(lean), z: Math.sin(towards) * Math.sin(lean) };
      const length = Math.min(species.height * p.scale * 0.6, 3.2);
      const foot = { x: p.x, y: p.y - 0.12 * p.scale, z: p.z };
      out.push({ a: foot, b: { x: foot.x + up.x * length, y: foot.y + up.y * length, z: foot.z + up.z * length }, radius: r * p.scale });
    }
    return out;
  }

  /** Plants drawn this frame per level (the last is the impostor), and their triangles. For labs and tests. */
  stats(): { instances: number[]; triangles: number; plants: number; kinds: Record<string, number> } {
    const instances = [0, 0, 0, 0];
    let triangles = 0;
    for (const row of this.lists) for (const l of row) {
      instances[l.level] += l.count;
      triangles += l.count * (l.level === IMPOSTOR ? 2 : this.species[l.species].lods[l.level].triangles);
    }
    const kinds: Record<string, number> = {};
    for (const it of this.items) kinds[this.species[it.s].id] = (kinds[this.species[it.s].id] ?? 0) + 1;
    return { instances, triangles, plants: this.items.length, kinds };
  }

  dispose(): void {
    this.group.removeFromParent();
    this.group.traverse((o) => { const mesh = o as Mesh; if (mesh.isMesh) mesh.geometry.dispose(); });
    for (const b of this.buffers) b.destroy();
    for (const t of this.textures) t.destroy();
    this.impostors.destroy();
    if (this.shadow) for (const c of this.shadow.cascades) c.buffer.destroy();
  }
}

/** 0..1 from a place, the same on every load. */
function hash(x: number, z: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return s - Math.floor(s);
}

/** Radius round a plant's centre that holds all of its full level, from the packed vertices (flora.wgsl). */
function sphereOf(words: Uint32Array, indices: Uint32Array, s: Species): number {
  const snorm = (v: number) => Math.max(-1, ((v << 16) >> 16) / 32767);
  let r2 = 0;
  for (const part of [s.lods[0].bark, s.lods[0].leaf]) {
    for (let k = part.first; k < part.first + part.count; k++) {
      const w = indices[k] * 6;
      const x = snorm(words[w] & 0xffff) * s.half[0];
      const y = snorm(words[w] >>> 16) * s.half[1];
      const z = snorm(words[w + 1] & 0xffff) * s.half[2];
      r2 = Math.max(r2, x * x + y * y + z * z);
    }
  }
  return Math.sqrt(r2);
}
