/** GPU side of the sky: owns the textures and runs the compute kernels of luts.wgsl. */
import { Kernel, type KernelGroup, type Resource } from '../../gpu/kernel.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { makeTexture } from '../../gpu/textures.ts';
import libraryCode from '../../shaders/sky.wgsl?raw';
import {
  ATMOSPHERE_HEIGHT, EYE_HEIGHT, FINE, GROUND_RADIUS, MARINE, OZONE_CENTRE, OZONE_HALF_WIDTH, PLANET_ALBEDO, RAYLEIGH_HEIGHT, SUN_RADIUS,
  gaussLegendre, type AirCoefficients, type Vec3Tuple, type Vec4Tuple,
} from './constants.ts';
import tableCode from './luts.wgsl?raw';

const COLUMNS_SIZE = [256, 64] as const;
const BOUNCE_SIZE = [64, 32] as const;
const SCATTER_SIZE = [128, 128] as const;
const VIEW_SIZE = [1024, 256] as const;
export const DATA_WIDTH = 256;
const CIRRUS_SIZE = 1024;
/** Panorama of cloud formations: bearing by elevation, see sky_formations in sky.wgsl. */
export const FORMATIONS_SIZE = [8192, 2048] as const;
/** Elevation nodes of the bounce integral below and above the horizon. */
const NODES = { down: 4, up: 8 };

const num = (v: number): string => (/[.e]/.test(String(v)) ? String(v) : `${v}.0`);
const vec = (v: readonly number[]): string => `vec${v.length}f(${v.map(num).join(', ')})`;
const list = (v: readonly number[]): string => `array<f32, ${v.length}>(${v.map((x) => num(Number(x.toPrecision(9)))).join(', ')})`;

function generatedConstants(): string {
  const down = gaussLegendre(NODES.down);
  const up = gaussLegendre(NODES.up);
  return /* wgsl */ `
const ATM_GROUND = ${num(GROUND_RADIUS)};
const ATM_TOP = ${num(ATMOSPHERE_HEIGHT)};
const ATM_EYE = ${num(EYE_HEIGHT)};
const ATM_HORIZON = ${num(Math.sqrt(ATMOSPHERE_HEIGHT * (2 * GROUND_RADIUS + ATMOSPHERE_HEIGHT)))};
const ATM_INV_HEIGHT = ${vec([1 / RAYLEIGH_HEIGHT, 1 / MARINE.height, 1 / FINE.height])};
const ATM_OZONE_CENTRE = ${num(OZONE_CENTRE)};
const ATM_OZONE_HALF_WIDTH = ${num(OZONE_HALF_WIDTH)};
const ATM_PLANET_ALBEDO = ${num(PLANET_ALBEDO)};
const ATM_SUN_RADIUS = ${num(SUN_RADIUS)};
const ATM_MARINE_ALBEDO = ${num(MARINE.albedo)};
const ATM_MARINE_G = ${vec(MARINE.lobes.g)};
const ATM_MARINE_WEIGHT = ${vec(MARINE.lobes.weight)};
const ATM_FINE_ALBEDO = ${num(FINE.albedo)};
const ATM_FINE_G = ${num(FINE.g)};
const ATM_COLUMNS_SIZE = ${vec(COLUMNS_SIZE)};
const ATM_BOUNCE_SIZE = ${vec(BOUNCE_SIZE)};
const ATM_SCATTER_SIZE = ${vec(SCATTER_SIZE)};
const ATM_NODES_DOWN = ${NODES.down};
const ATM_NODES_UP = ${NODES.up};
const ATM_AZIMUTHS = 4;
const ATM_NODE_X = ${list([...down.x, ...up.x].map((x) => (x + 1) / 2))};
const ATM_NODE_W = ${list([...down.w, ...up.w].map((w) => w / 2))};
`;
}

/** A light source in world space together with its spectral to RGB rows (strength included). */
export interface TableLight {
  direction: Vec3Tuple;
  rows: readonly Vec4Tuple[];
  on: boolean;
}

const lightFields = { direction: 'vec4f', toRed: 'vec4f', toGreen: 'vec4f', toBlue: 'vec4f' } as const;

interface ScatterLayers { smooth: GPUTexture; marine: GPUTexture; fine: GPUTexture }

export class SkyTables {
  /** Sky radiance, upper hemisphere, without discs, stars and cirrus. */
  readonly view: GPUTexture;
  /** Prefiltered radiance for reflections, mips hold increasing roughness. */
  readonly reflection: GPUTexture;
  /** Parameters and transmittance, written by the CPU. */
  readonly data: GPUTexture;
  readonly cirrus: GPUTexture;
  /** Written from outside, by render/sky/formations.ts. */
  readonly formations: GPUTexture;
  readonly sampler: GPUSampler;
  readonly cirrusSampler: GPUSampler;
  readonly reflectionLevels: number;

  private readonly columns: GPUTexture;
  private readonly bounce: GPUTexture;
  private readonly sunLayers: ScatterLayers;
  private readonly moonLayers: ScatterLayers;
  private readonly chain: GPUTexture;

  private readonly air;
  private readonly sun;
  private readonly moon;
  private readonly glow: GPUBuffer;

  private readonly columnsKernel: Kernel;
  private readonly bounceKernel: Kernel;
  private readonly scatterKernel: Kernel;
  private readonly viewKernel: Kernel;
  private readonly mirrorKernel: Kernel;
  private readonly patternKernel: Kernel;

  private readonly columnsGroup: KernelGroup;
  private readonly bounceGroup: KernelGroup;
  private readonly sunGroup: KernelGroup;
  private readonly moonGroup: KernelGroup;
  private readonly viewGroup: KernelGroup;
  private readonly mirrorGroup: KernelGroup;
  private readonly patternGroup: KernelGroup;
  private readonly chainSteps: { group: KernelGroup; size: number }[] = [];
  private readonly cirrusSteps: { group: KernelGroup; size: number }[] = [];
  private readonly filterSteps: { group: KernelGroup; size: number; settings: GPUBuffer }[] = [];
  private readonly weighKernel: Kernel;
  private readonly shrinkKernel: Kernel;
  private readonly patternShrinkKernel: Kernel;
  private readonly prefilterKernel: Kernel;
  private columnsReady = false;
  private cirrusReady = false;

  constructor(private readonly device: GPUDevice, reflectionSize: number) {
    const texture = (label: string, size: readonly [number, number], format: GPUTextureFormat, mips = 1): GPUTexture =>
      makeTexture(device, { label: `sky.${label}`, width: size[0], height: size[1], format, mips });
    const layers = (label: string): ScatterLayers => ({
      smooth: texture(`${label}.smooth`, SCATTER_SIZE, 'rgba32float'),
      marine: texture(`${label}.marine`, SCATTER_SIZE, 'rgba32float'),
      fine: texture(`${label}.fine`, SCATTER_SIZE, 'rgba32float'),
    });
    // The roughest level keeps 16 x 16 texels.
    this.reflectionLevels = Math.round(Math.log2(reflectionSize)) - 3;
    this.columns = texture('columns', COLUMNS_SIZE, 'rgba32float');
    this.bounce = texture('bounce', BOUNCE_SIZE, 'rgba16float');
    this.sunLayers = layers('sun');
    this.moonLayers = layers('moon');
    this.view = texture('view', VIEW_SIZE, 'rgba16float');
    this.reflection = texture('reflection', [reflectionSize, reflectionSize], 'rgba16float', this.reflectionLevels);
    this.chain = texture('chain', [reflectionSize / 2, reflectionSize / 2], 'rgba16float', this.reflectionLevels);
    this.cirrus = texture('cirrus', [CIRRUS_SIZE, CIRRUS_SIZE], 'rgba8unorm', Math.log2(CIRRUS_SIZE) - 1);
    // A canvas is copied into it, which needs a render target; the largest side a WebGPU device has to offer is 8192.
    this.formations = makeTexture(device, { label: 'sky.formations', width: FORMATIONS_SIZE[0], height: FORMATIONS_SIZE[1], format: 'rgba8unorm', renderable: true, storage: false });
    this.data = device.createTexture({ label: 'sky.data', size: [DATA_WIDTH, 2], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC });

    this.sampler = device.createSampler({ label: 'sky.clamp', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
    this.cirrusSampler = device.createSampler({ label: 'sky.repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' });

    this.air = new UniformStruct(device, 'AtmAir', { rayleigh: 'vec4f', marine: 'vec4f', fine: 'vec4f', ozone: 'vec4f' });
    this.sun = new UniformStruct(device, 'AtmLight', lightFields);
    this.moon = new UniformStruct(device, 'AtmLight', lightFields);
    this.glow = device.createBuffer({ label: 'sky.glow', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    const code = `${generatedConstants()}\n${libraryCode}\n${tableCode}`;
    const kernel = (name: string): Kernel => new Kernel(device, { label: `sky.${name}`, code, entry: `${name}_main` });
    this.columnsKernel = kernel('columns');
    this.bounceKernel = kernel('bounce');
    this.scatterKernel = kernel('scatter');
    this.viewKernel = kernel('view');
    this.mirrorKernel = kernel('mirror');
    this.weighKernel = kernel('weigh');
    this.shrinkKernel = kernel('shrink');
    this.prefilterKernel = kernel('prefilter');
    this.patternKernel = kernel('pattern');
    this.patternShrinkKernel = kernel('pattern_shrink');

    const level = (t: GPUTexture, mip: number): GPUTextureView => t.createView({ baseMipLevel: mip, mipLevelCount: 1 });
    const common: Record<string, Resource> = { gAir: this.air, gColumns: this.columns, gBounce: this.bounce, gSmp: this.sampler };
    this.columnsGroup = this.columnsKernel.group({ outColumns: this.columns });
    this.bounceGroup = this.bounceKernel.group({ ...common, outBounce: this.bounce });
    const scatterGroup = (light: UniformStruct<typeof lightFields>, out: ScatterLayers): KernelGroup =>
      this.scatterKernel.group({ ...common, gLight: light, outSmooth: out.smooth, outMarine: out.marine, outFine: out.fine });
    this.sunGroup = scatterGroup(this.sun, this.sunLayers);
    this.moonGroup = scatterGroup(this.moon, this.moonLayers);
    this.viewGroup = this.viewKernel.group({
      gSun: this.sun, gMoon: this.moon, gSmp: this.sampler, gGlow: this.glow, outView: this.view,
      gSunSmooth: this.sunLayers.smooth, gSunMarine: this.sunLayers.marine, gSunFine: this.sunLayers.fine,
      gMoonSmooth: this.moonLayers.smooth, gMoonMarine: this.moonLayers.marine, gMoonFine: this.moonLayers.fine,
    });
    this.mirrorGroup = this.mirrorKernel.group({
      gView: this.view, gSmp: this.sampler, gData: this.data, gCirrus: this.cirrus, gCirrusSmp: this.cirrusSampler, gFormations: this.formations, outReflection: level(this.reflection, 0),
    });
    this.patternGroup = this.patternKernel.group({ outPattern: level(this.cirrus, 0) });

    for (let mip = 0; mip < this.chain.mipLevelCount; mip++) {
      const finer = mip === 0 ? level(this.reflection, 0) : level(this.chain, mip - 1);
      const average = mip === 0 ? this.weighKernel : this.shrinkKernel;
      this.chainSteps.push({ group: average.group({ gFiner: finer, outCoarser: level(this.chain, mip) }), size: this.chain.width >> mip });
    }
    for (let mip = 1; mip < this.cirrus.mipLevelCount; mip++) {
      this.cirrusSteps.push({ group: this.patternShrinkKernel.group({ gFiner: level(this.cirrus, mip - 1), outPatternLevel: level(this.cirrus, mip) }), size: CIRRUS_SIZE >> mip });
    }
    for (let mip = 1; mip < this.reflectionLevels; mip++) {
      // Inverse of the level choice in sky_reflection.
      const roughness = (mip / (this.reflectionLevels - 1)) ** 1.5;
      const settings = new UniformStruct(device, 'AtmFilter', { roughness: 'f32', samples: 'f32' });
      settings.set({ roughness, samples: Math.min(32 * 2 ** (mip - 1), 512) }).flush();
      this.filterSteps.push({
        group: this.prefilterKernel.group({ gChain: this.chain, gSmp: this.sampler, gFilter: settings, outReflection: level(this.reflection, mip) }),
        size: reflectionSize >> mip,
        settings: settings.buffer,
      });
    }
  }

  setAir(air: AirCoefficients): void {
    this.air.set({ rayleigh: air.rayleigh, marine: air.marine, fine: air.fine, ozone: air.ozone }).flush();
  }

  setLights(sun: TableLight, moon: TableLight, glow: Vec3Tuple): void {
    for (const [uniform, light] of [[this.sun, sun], [this.moon, moon]] as const) {
      uniform.set({ direction: [...light.direction, light.on ? 1 : 0], toRed: light.rows[0], toGreen: light.rows[1], toBlue: light.rows[2] }).flush();
    }
    this.device.queue.writeBuffer(this.glow, 0, new Float32Array([...glow, 0]));
  }

  private pass(encoder: GPUCommandEncoder, label: string, profiler: Profiler | undefined, body: (pass: GPUComputePassEncoder) => void): void {
    const pass = encoder.beginComputePass({ label, ...profiler?.pass(label) });
    body(pass);
    pass.end();
  }

  /** Multiple scattering; needed after a change of haze or ozone. */
  encodeAir(encoder: GPUCommandEncoder, profiler?: Profiler): void {
    this.pass(encoder, 'sky.air', profiler, (pass) => {
      if (!this.columnsReady) this.columnsKernel.dispatch(pass, this.columnsGroup, ...COLUMNS_SIZE);
      this.columnsReady = true;
      this.bounceKernel.dispatch(pass, this.bounceGroup, ...BOUNCE_SIZE);
    });
  }

  encodeView(encoder: GPUCommandEncoder, moon: boolean, profiler?: Profiler): void {
    this.pass(encoder, 'sky.view', profiler, (pass) => {
      this.scatterKernel.dispatch(pass, this.sunGroup, ...SCATTER_SIZE);
      if (moon) this.scatterKernel.dispatch(pass, this.moonGroup, ...SCATTER_SIZE);
      this.viewKernel.dispatch(pass, this.viewGroup, ...VIEW_SIZE);
    });
  }

  encodeCirrusPattern(encoder: GPUCommandEncoder, profiler?: Profiler): void {
    if (this.cirrusReady) return;
    this.cirrusReady = true;
    this.pass(encoder, 'sky.cirrus', profiler, (pass) => {
      this.patternKernel.dispatch(pass, this.patternGroup, CIRRUS_SIZE, CIRRUS_SIZE);
      for (const step of this.cirrusSteps) this.patternShrinkKernel.dispatch(pass, step.group, step.size, step.size);
    });
  }

  /** Sharp level plus the given rough levels (1 .. reflectionLevels - 1). */
  encodeReflection(encoder: GPUCommandEncoder, sharp: boolean, roughLevels: readonly number[], profiler?: Profiler): void {
    this.pass(encoder, 'sky.reflection', profiler, (pass) => {
      if (sharp) {
        this.mirrorKernel.dispatch(pass, this.mirrorGroup, this.reflection.width, this.reflection.height);
        this.chainSteps.forEach((step, i) => (i === 0 ? this.weighKernel : this.shrinkKernel).dispatch(pass, step.group, step.size, step.size));
      }
      for (const mip of roughLevels) {
        const step = this.filterSteps[mip - 1];
        this.prefilterKernel.dispatch(pass, step.group, step.size, step.size);
      }
    });
  }

  destroy(): void {
    const { sunLayers: s, moonLayers: m } = this;
    for (const t of [this.view, this.reflection, this.data, this.cirrus, this.formations, this.columns, this.bounce, this.chain, s.smooth, s.marine, s.fine, m.smooth, m.marine, m.fine]) t.destroy();
    for (const b of [this.air.buffer, this.sun.buffer, this.moon.buffer, this.glow, ...this.filterSteps.map((s) => s.settings)]) b.destroy();
  }
}
