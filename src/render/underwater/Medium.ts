/** Passes that put the water in front of the lens: probe, light map, shafts, composition. */
import { WORLD_WGSL } from '../../app/contracts.ts';
import { Kernel, type Resource } from '../../gpu/kernel.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { Readback } from '../../gpu/readback.ts';
import { makeTexture } from '../../gpu/textures.ts';
import { LIGHT_SIZE, LINE_GRID, STATE_BYTES, type UnderFrame } from './frame.ts';
import mediumCode from './medium.wgsl?raw';
import opticsCode from './optics.wgsl?raw';
import type { LevelHook, UnderwaterSources } from './types.ts';
import waterlineCode from './waterline.wgsl?raw';

const MIPS = Math.log2(LIGHT_SIZE) - 1;

/** Without wind waves the drawn surface is the simulated one. */
export const PLAIN_LEVEL: LevelHook = { code: 'fn under_level(xz: vec2f, water: vec2f) -> f32 { return water.x; }', bindings: {} };

export interface MediumTargets { color: GPUTexture; depthScene: GPUTexture; depthWater: GPUTexture }

export class Medium {
  /** GPU side submersion state of this frame, see under_State in medium.wgsl. */
  readonly state: GPUBuffer;
  /** r32float: height of the near plane above the water, with one node of border. */
  readonly line: GPUTexture;
  readonly light: GPUTexture;
  readonly readback: Readback;
  private readonly kernels: Record<'line' | 'measure' | 'lightMap' | 'lightMip' | 'march' | 'compose', Kernel>;
  private readonly smp: GPUSampler;
  private readonly lightSmp: GPUSampler;
  private readonly levels: GPUTextureView[];
  private out: GPUTexture | null = null;
  private shafts: GPUTexture | null = null;
  private reach: GPUTexture | null = null;

  constructor(private readonly device: GPUDevice, private readonly frame: UnderFrame, private readonly src: UnderwaterSources, private readonly hook: LevelHook) {
    const code = `${WORLD_WGSL}${frame.wgsl}${opticsCode}\n${waterlineCode}\n${this.hook.code}\n${mediumCode}`;
    const k = (entry: string) => new Kernel(device, { label: `under.${entry}`, code, entry });
    this.kernels = { line: k('line'), measure: k('measure'), lightMap: k('lightMap'), lightMip: k('lightMip'), march: k('march'), compose: k('compose') };
    this.smp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.lightSmp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 16 });
    this.state = device.createBuffer({ label: 'under.state', size: STATE_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    this.readback = new Readback(device, STATE_BYTES, 'under.state');
    this.line = makeTexture(device, { label: 'under.line', width: LINE_GRID[0], height: LINE_GRID[1], format: 'r32float' });
    this.light = makeTexture(device, { label: 'under.light', width: LIGHT_SIZE, format: 'rgba16float', mips: MIPS });
    this.levels = Array.from({ length: MIPS }, (_, i) => this.light.createView({ baseMipLevel: i, mipLevelCount: 1 }));
  }

  private shared(): Record<string, Resource> {
    const { src } = this;
    return {
      F: this.frame, smp: this.smp, surf: src.surface, caustics: src.caustics.texture, foamTex: src.foam.read, heights: src.sandHeight.read, flowTex: src.flow,
      lineTex: this.line, lightSmp: this.lightSmp, S: this.state, ...this.hook.bindings,
    };
  }

  /** Where is the lens relative to the water? A few microseconds. */
  probe(encoder: GPUCommandEncoder, tag: number, profiler?: Profiler): (() => void) | null {
    const { kernels: k } = this;
    const res = this.shared();
    const pass = encoder.beginComputePass({ label: 'under.probe', ...profiler?.pass('under.probe') });
    k.line.dispatch(pass, k.line.group({ ...res, lineOut: this.line }), ...LINE_GRID);
    k.measure.dispatch(pass, k.measure.group({ ...res, stateOut: this.state }), 1);
    pass.end();
    return this.readback.copy(encoder, this.state, tag);
  }

  private fit(width: number, height: number): void {
    if (this.out?.width === width && this.out.height === height) return;
    this.release();
    const hw = (width + 1) >> 1;
    const hh = (height + 1) >> 1;
    this.out = makeTexture(this.device, { label: 'under.color', width, height, format: 'rgba16float', renderable: true });
    this.shafts = makeTexture(this.device, { label: 'under.shafts', width: hw, height: hh, format: 'rgba16float' });
    this.reach = makeTexture(this.device, { label: 'under.reach', width: hw, height: hh, format: 'r32float' });
  }

  release(): void {
    for (const t of [this.out, this.shafts, this.reach]) t?.destroy();
    this.out = this.shafts = this.reach = null;
  }

  /** Returns the picture with the water in it; the input stays untouched. */
  encode(encoder: GPUCommandEncoder, t: MediumTargets, profiler?: Profiler): GPUTexture {
    const { width, height } = t.color;
    this.fit(width, height);
    const { kernels: k, out, shafts, reach } = this;
    const res: Record<string, Resource> = { ...this.shared(), color: t.color, depthScene: t.depthScene, depthWater: t.depthWater, shaftTex: shafts!, reachTex: reach!, lightTex: this.light };

    const light = encoder.beginComputePass({ label: 'under.light', ...profiler?.pass('under.light') });
    k.lightMap.dispatch(light, k.lightMap.group({ ...res, lightOut: this.levels[0] }), LIGHT_SIZE, LIGHT_SIZE);
    for (let i = 1; i < MIPS; i++) k.lightMip.dispatch(light, k.lightMip.group({ ...res, finer: this.levels[i - 1], lightOut: this.levels[i] }), LIGHT_SIZE >> i, LIGHT_SIZE >> i);
    light.end();

    const march = encoder.beginComputePass({ label: 'under.march', ...profiler?.pass('under.march') });
    k.march.dispatch(march, k.march.group({ ...res, shaftOut: shafts!, reachOut: reach! }), shafts!.width, shafts!.height);
    march.end();

    const compose = encoder.beginComputePass({ label: 'under.compose', ...profiler?.pass('under.compose') });
    k.compose.dispatch(compose, k.compose.group({ ...res, dst: out! }), width, height);
    compose.end();
    return out!;
  }
}
