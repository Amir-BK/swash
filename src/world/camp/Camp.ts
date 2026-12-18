/**
 * What makes a place feel lived in, after its Scene.mood (world/scenes/types.ts): a campfire on the sand, lit from
 * dusk to dawn, over a bed of ash in its ring of stones; fireflies at the edge of the wood; the plankton's glow in
 * stirred water (render/materials/water.wgsl); the warmth of the picture (post grade); and what the ears should hear
 * of it (fire, animals: audio/dsp/nature.ts). The stones and the wood, scanned, are the scene's layout.
 *
 *   const camp = await Camp.create(view, world);   // null where the scene has no mood
 *   camp.update(seconds, sunElevation);             // every frame, before View.render
 *
 * The ash is solid (render/Solids.ts, in the body pool: it casts shadows and the sand gives way under it). The
 * flames, embers, sparks and fireflies are sprites of light (camp.wgsl) added to the picture after the water, as
 * bright as they are, as is the light the fire throws (frame_fireLight). The plankton's glow is given against what the sky
 * lights at the hour (mood.w), so it stays a faint glow by moonlight and on a moonless night alike.
 */
import { AddEquation, BufferAttribute, BufferGeometry, CustomBlending, CylinderGeometry, DoubleSide, Matrix4, Mesh, NodeMaterial, OneFactor, ZeroFactor } from 'three/webgpu';
import { attribute, cameraProjectionMatrix, cameraViewMatrix, outputStruct, varying, vec4 } from 'three/tsl';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { DOMAIN, type Vec3 } from '../../app/contracts.ts';
import { downloadFloats } from '../../gpu/download.ts';
import { SolidSet } from '../../render/Solids.ts';
import type { View } from '../../render/View.ts';
import { fragCoord, shader, split } from '../../render/wgsl.ts';
import type { World } from '../../sim/World.ts';
import { random } from '../layout.ts';
import type { SceneMood } from '../scenes/types.ts';
import campCode from './camp.wgsl?raw';

const RAD = Math.PI / 180;
/** Height of the flames' middle above the foot of the fire, where the light comes from. */
const LIGHT_HEIGHT = 0.42;
/**
 * The fire's light: about 2500 lm of a wood fire at 1900 K, as illuminance at 1 m in units of 10 klx, linear sRGB.
 * 2500 lm / 4 pi sr = 200 cd = 200 lx at 1 m; the colour normalised to that luminance.
 */
const FIRE_RGB: [number, number, number] = [1.0, 0.43, 0.12];
const FIRE_LUX = 200;
/** Metres up to which the fire lights anything at all. */
const FIRE_REACH = 16;
/** Tallest flames, metres. */
const FLAMES = 0.85;

/** What the ears need of the camp, see audio. */
export interface CampSound {
  /** The fire: where, and how strongly it burns, 0..1. */
  fire: { x: number; y: number; z: number; strength: number };
  /** 1 in full day, 0 at night. */
  daylight: number;
  /** Animals of the place, Scene.mood.fauna. */
  fauna: number;
}

const ASH = /* wgsl */ `fn camp_ash(local: vec3f, p: vec3f, n: vec3f, data: vec4f, wet: f32, pixel: vec4f) -> Solid {
  // The bed of ash: black towards the middle where the coals lie, grey ash with bits of charcoal around them, and
  // at the rim sooty sand that thins out into the beach, ragged, so the heap has no edge of its own. data.z a seed.
  let s = data.z * 31.0;
  let q = local.xz * 18.0 + s;
  let r = length(local.xz) + 0.09 * gnoise(local.xz * 7.0 + s) + 0.04 * gnoise(local.xz * 23.0 - s);
  let middle = 1.0 - smoothstep(0.24, 0.4, r);
  let bits = max(smoothstep(0.35, 0.7, gnoise(q)) * 0.6, middle) * 0.9;
  let ash = mix(vec3f(0.06, 0.056, 0.052), vec3f(0.115, 0.108, 0.1), 0.5 + 0.5 * gnoise(q * 0.4));
  var c = mix(ash, vec3f(0.035, 0.03, 0.028), bits);
  // The dry sand of the beach (sand_DRY in shaders/sand.wgsl), greyed by soot towards the ash.
  let sand = vec3f(0.47, 0.367, 0.26) * mix(0.45, 1.0, smoothstep(0.42, 0.58, r));
  c = mix(c, sand, smoothstep(0.38, 0.52, r + 0.05 * gnoise(q * 0.7)));
  return Solid(c, n, 0.95, 0.02, 0.9);
}`;

/** A sprite per corner: corner xy, kind z (camp.wgsl CAMP_*); data xyz place, w seed. */
function sprites(list: { kind: number; at: [number, number, number]; seed: number }[]): BufferGeometry {
  const corner: number[] = [];
  const data: number[] = [];
  const index: number[] = [];
  list.forEach((s, i) => {
    for (const [x, y] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      corner.push(x, y, s.kind);
      data.push(...s.at, s.seed);
    }
    index.push(4 * i, 4 * i + 1, 4 * i + 2, 4 * i, 4 * i + 2, 4 * i + 3);
  });
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(corner), 3));
  g.setAttribute('campData', new BufferAttribute(new Float32Array(data), 4));
  g.setIndex(index);
  return g;
}

/** The bed of ash: a low heap with a ragged rim, as ash and sand lie after many fires, not a turned disc. */
function ashBed(): BufferGeometry {
  const g = new CylinderGeometry(0.16, 0.5, 0.07, 32, 2);
  g.deleteAttribute('uv');
  const p = g.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), z = p.getZ(i);
    const a = Math.atan2(z, x);
    const k = 1 + 0.13 * Math.sin(3 * a + 1.1) + 0.08 * Math.sin(7 * a + 0.4) + 0.05 * Math.sin(12 * a + 2.3);
    p.setXYZ(i, x * k, p.getY(i), z * k);
  }
  const m = mergeVertices(g);
  m.computeVertexNormals();
  return m;
}

export class Camp {
  /** Smoothed flicker of the fire, and the random walks behind it. */
  private flicker = 1;
  private readonly walk = [0, 0, 0];
  private seed = 1;
  private time = 0;
  private strength = 0;
  private daylight = 1;
  /** The wood as capsules for the physics (Physics.addObstacle): the teepee over the ash and the log to sit on. */
  readonly obstacles: { a: Vec3; b: Vec3; radius: number }[] = [];

  private constructor(private readonly view: View, private readonly mood: SceneMood, private readonly foot: [number, number, number] | null) {}

  static async create(view: View, world: World): Promise<Camp | null> {
    const mood = world.scene.mood;
    if (!mood) return null;
    const { device, pool } = world;
    const n = world.sand.size;
    const heights = await downloadFloats(device, world.sand.height.read);
    const ground = (x: number, z: number): number => {
      const i = Math.min(n - 1, Math.max(0, Math.floor((x / DOMAIN + 0.5) * n)));
      const j = Math.min(n - 1, Math.max(0, Math.floor((z / DOMAIN + 0.5) * n)));
      return heights[j * n + i];
    };
    // Beyond the simulated square the ground is not known here: the back of the beach stands about there.
    const groundOr = (x: number, z: number): number => (Math.max(Math.abs(x), Math.abs(z)) < DOMAIN / 2 - 0.5 ? ground(x, z) : 1.5);
    const list: { kind: number; at: [number, number, number]; seed: number }[] = [];
    let foot: [number, number, number] | null = null;
    const obstacles: { a: Vec3; b: Vec3; radius: number }[] = [];
    const r = random(1712);

    if (mood.camp) {
      const { x, z } = mood.camp;
      const y = ground(x, z);
      foot = [x, y, z];
      // The wood itself is scanned and laid out by the scene with its stones (Placement kind 'wood').
      const skin = view.surfaces.solid({ name: 'camp_ash', params: '', args: {}, call: '', code: ASH });
      const bed = ashBed();
      const shape = pool.addShape([bed], bed);
      const set = view.solids.add(new SolidSet([bed], skin, 0.6, 1));
      // The bed of ash: a low heap, its rim down in the sand.
      set.add(pool.addBody(shape, new Matrix4().makeTranslation(x, y - 0.03, z), { fixed: true }), [1, 0.07, r(), 0]);
      // One steps round the fire, not through it.
      obstacles.push({ a: { x, y: y + 0.2, z }, b: { x, y: y + 0.3, z }, radius: 0.3 });
      list.push({ kind: 1, at: [x, y + 0.02, z], seed: r() }, { kind: 0, at: [x, y, z], seed: r() }, { kind: 0, at: [x + 0.06, y, z - 0.05], seed: r() }, { kind: 2, at: [x, y, z], seed: r() });
      // The sand gives way under the wood without heaping up around it.
      world.sand.settle();
    }

    if (mood.fireflies) {
      const [x0, z0, x1, z1] = mood.fireflies.box;
      for (let i = 0; i < mood.fireflies.count; i++) {
        // More of them near the wood at the back than out on the open sand, none in the fire's light.
        const x = x0 + (x1 - x0) * r();
        const z = z0 + (z1 - z0) * Math.sqrt(r());
        if (foot && Math.hypot(x - foot[0], z - foot[2]) < 5) continue;
        list.push({ kind: 3, at: [x, groundOr(x, z) + 0.5 + 1.8 * r() * r(), z], seed: r() });
      }
    }
    if (list.length) {
      const g = sprites(list);
      const libs = [...view.surfaces.base, split(split(campCode, 'camp_vertex').rest, 'camp_fragment').rest];
      const frame = view.frame;
      const corner = attribute('position', 'vec3');
      const data = attribute('campData', 'vec4');
      const position = varying(shader(split(campCode, 'camp_vertex').fn, libs)({ frame, corner, data }), 'vCamp') as never;
      const out = shader(split(campCode, 'camp_fragment').fn, libs)({
        frame, corner: varying(corner, 'vCampCorner'), data: varying(data, 'vCampData'), sceneDepth: view.surfaces.opaqueDepth, pixel: fragCoord,
      }) as unknown as { element(i: number): never };
      const m = new NodeMaterial();
      m.name = 'camp.lights';
      m.vertexNode = cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(position, 1)) as never;
      m.fragmentNode = outputStruct(out.element(0), out.element(1)) as never;
      // Light added as it is; the alpha of the picture (how strongly wet sand mirrors, read by the water) stays.
      m.transparent = true;
      m.blending = CustomBlending;
      m.blendEquation = m.blendEquationAlpha = AddEquation;
      m.blendSrc = m.blendDst = OneFactor;
      m.blendSrcAlpha = ZeroFactor;
      m.blendDstAlpha = OneFactor;
      m.depthWrite = false;
      // Billboards turned to the eye from either side; which way their corners wind does not matter.
      m.side = DoubleSide;
      const mesh = new Mesh(g, m);
      mesh.frustumCulled = false;
      mesh.renderOrder = 200;
      // After the water: drawn into the opaque picture, they were seen through the water behind them, refracted and
      // filtered, and the flames came out green over the lagoon. The water mirrors the fire by itself (water.wgsl).
      view.sea.add(mesh);
    }
    const camp = new Camp(view, mood, foot);
    camp.obstacles.push(...obstacles);
    return camp;
  }

  /** Every frame: `dt` seconds, `sunElevation` radians. Sets the fire's light and the lights of the night. */
  update(dt: number, sunElevation: number): void {
    const { view, mood, foot, walk } = this;
    this.time += dt;
    const e = sunElevation / RAD;
    // Lit in the golden hour (the lagoon's sun stands 15 degrees up at half past five), burning through the night, gone
    // with the morning.
    const lit = smoothstep(24, 14, e);
    this.strength += (lit - this.strength) * Math.min(1, dt / 2);
    if (Math.abs(lit - this.strength) > 0.5) this.strength = lit;
    this.daylight = smoothstep(-8, 6, e);
    // Flicker: slow breathing of the fire, quick licks, and now and then a log settling.
    for (let i = 0; i < walk.length; i++) {
      const tau = [1.6, 0.35, 0.09][i];
      const k = Math.exp(-dt / tau);
      walk[i] = walk[i] * k + Math.sqrt(1 - k * k) * this.normal();
    }
    const target = 1 + 0.1 * walk[0] + 0.08 * walk[1] + 0.05 * walk[2];
    this.flicker += (target - this.flicker) * Math.min(1, dt / 0.04);
    const s = this.strength;
    const camp = view.camp;
    if (foot && s > 0.002) {
      const lux = (FIRE_LUX / 1e4) * s * this.flicker / luminance(FIRE_RGB);
      camp.fire[0] = foot[0] + 0.03 * walk[1];
      camp.fire[1] = foot[1] + LIGHT_HEIGHT * (0.7 + 0.3 * s) + 0.04 * walk[0];
      camp.fire[2] = foot[2] + 0.03 * walk[2];
      camp.fire[3] = FIRE_REACH;
      camp.light[0] = FIRE_RGB[0] * lux;
      camp.light[1] = FIRE_RGB[1] * lux;
      camp.light[2] = FIRE_RGB[2] * lux;
      camp.light[3] = FLAMES * (0.55 + 0.45 * s) * (0.85 + 0.25 * this.flicker * this.flicker);
    } else {
      camp.light[0] = camp.light[1] = camp.light[2] = camp.light[3] = 0;
    }
    camp.mood[0] = foot ? s * Math.min(1.2, this.flicker) : 0;
    camp.mood[1] = mood.fireflies ? smoothstep(-3, -9, e) : 0;
    camp.mood[2] = mood.plankton * smoothstep(-2, -9, e);
    // A dim ground in the sky's light, raised to the share of it that the exposure (post.wgsl, meter) follows.
    const ground = 0.064 * Math.max(view.sky.brightness, 1e-6);
    camp.mood[3] = Math.min(2 ** 1.34 * ground ** 0.7, 1.5);
  }

  get sound(): CampSound {
    const { foot } = this;
    return {
      fire: { x: foot?.[0] ?? 0, y: (foot?.[1] ?? 0) + 0.3, z: foot?.[2] ?? 0, strength: foot ? this.strength : 0 },
      daylight: this.daylight,
      fauna: this.mood.fauna,
    };
  }

  /** Gains of the picture for the place and hour, Scene.mood.grade: day, golden towards a low sun, neutral at night. */
  grade(sunElevation: number): [number, number, number] {
    const g = this.mood.grade;
    if (!g) return [1, 1, 1];
    const e = sunElevation / RAD;
    const low = smoothstep(26, 8, e);
    const fade = smoothstep(-7, 0, e);
    return [0, 1, 2].map((i) => 1 + ((g.day[i] + (g.low[i] - g.day[i]) * low) - 1) * fade) as [number, number, number];
  }

  /** A standard normal number, cheap. */
  private normal(): number {
    let s = 0;
    for (let i = 0; i < 4; i++) {
      this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
      s += this.seed / 4294967296;
    }
    return (s - 2) * 1.732;
  }
}

function luminance(c: readonly number[]): number { return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; }

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
