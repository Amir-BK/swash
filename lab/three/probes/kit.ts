/**
 * Tiny assertion kit for the three.js probes: every claim in docs/notes/three-cookbook.md
 * that can break with a three.js upgrade is checked here against real pixels.
 */
import { FloatType, NearestFilter, NodeMaterial, QuadMesh, RenderTarget, RGBAFormat, type Node, type WebGPURenderer } from 'three/webgpu';
import type { Lab } from '../../harness.ts';

export interface Ctx {
  lab: Lab;
  device: GPUDevice;
  /** Renderer in the configuration the app uses: own device, reversed depth, no tone mapping. */
  renderer: WebGPURenderer;
}

export interface Probe {
  id: string;
  title: string;
  run(ctx: Ctx, t: Check): Promise<void>;
}

export class Check {
  passed = 0;
  failed = 0;
  constructor(private readonly id: string) {}
  private line(ok: boolean, text: string): void {
    if (ok) this.passed++; else this.failed++;
    console[ok ? 'log' : 'error'](`[log] ${ok ? 'ok  ' : 'FAIL'} ${this.id} ${text}`);
  }
  near(what: string, got: ArrayLike<number> | number, want: ArrayLike<number> | number, eps = 1e-3): void {
    const g = typeof got === 'number' ? [got] : Array.from(got);
    const w = typeof want === 'number' ? [want] : Array.from(want);
    const ok = g.length === w.length && g.every((v, i) => Math.abs(v - w[i]) <= eps);
    this.line(ok, `${what}: ${fmt(g)}${ok ? '' : ` (expected ${fmt(w)})`}`);
  }
  equal(what: string, got: unknown, want: unknown): void {
    this.line(got === want, `${what}: ${String(got)}${got === want ? '' : ` (expected ${String(want)})`}`);
  }
  isTrue(what: string, ok: boolean, detail = ''): void { this.line(ok, detail ? `${what}: ${detail}` : what); }
  note(text: string): void { console.log(`[log] info ${this.id} ${text}`); }
}

const fmt = (v: number[]): string => v.length > 12 ? `[${v.slice(0, 12).map(round).join(', ')}, ...]` : v.length === 1 ? String(round(v[0])) : `[${v.map(round).join(', ')}]`;
const round = (v: number): number => Math.round(v * 1e5) / 1e5;

/** Runs a fragment expression on a w x h float target and returns the raw pixels (RGBA32F, row 0 = top). */
export async function evalFragment(renderer: WebGPURenderer, node: Node, w = 1, h = 1): Promise<Float32Array> {
  const rt = floatTarget(w, h);
  const material = new NodeMaterial();
  material.fragmentNode = node;
  await renderQuad(renderer, material, rt);
  const px = await readTarget(renderer, rt);
  rt.dispose();
  material.dispose();
  return px;
}

export function floatTarget(w: number, h: number, depthBuffer = false): RenderTarget {
  return new RenderTarget(w, h, { type: FloatType, format: RGBAFormat, depthBuffer, minFilter: NearestFilter, magFilter: NearestFilter });
}

export function renderQuad(renderer: WebGPURenderer, material: NodeMaterial, rt: RenderTarget | null): void {
  const previous = renderer.getRenderTarget();
  renderer.setRenderTarget(rt);
  new QuadMesh(material).render(renderer);
  renderer.setRenderTarget(previous);
}

export async function readTarget(renderer: WebGPURenderer, rt: RenderTarget, index = 0): Promise<Float32Array> {
  return (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, rt.width, rt.height, index)) as Float32Array;
}

/** Runs something that must fail and returns the first GPU error; console output of three.js is muted meanwhile. */
export async function expectGpuError(device: GPUDevice, body: () => Promise<unknown>): Promise<string> {
  const { error, warn } = console;
  console.error = console.warn = () => {};
  let first = '';
  const listen = (e: Event): void => { e.preventDefault(); e.stopImmediatePropagation(); first ||= (e as GPUUncapturedErrorEvent).error.message; };
  device.addEventListener('uncapturederror', listen, { capture: true });
  device.pushErrorScope('validation');
  try { await body(); } catch (e) { first ||= (e as Error).message; }
  first = (await device.popErrorScope())?.message ?? first;
  await device.queue.onSubmittedWorkDone();
  device.removeEventListener('uncapturederror', listen, { capture: true });
  console.error = error;
  console.warn = warn;
  return first;
}

/** Counts calls on the GPUDevice / GPUQueue while `body` runs. */
export async function countGpuCalls(device: GPUDevice, body: () => void | Promise<void>): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const restore: (() => void)[] = [];
  const spy = (target: any, names: string[]): void => {
    for (const name of names) {
      const original = target[name];
      counts[name] = 0;
      target[name] = function (...args: unknown[]) { counts[name]++; return original.apply(target, args); };
      restore.push(() => { delete target[name]; });
    }
  };
  spy(device, ['createRenderPipeline', 'createRenderPipelineAsync', 'createShaderModule', 'createBindGroup', 'createBindGroupLayout', 'createTexture', 'createBuffer', 'createCommandEncoder', 'createSampler']);
  spy(device.queue, ['submit', 'writeBuffer', 'writeTexture']);
  try { await body(); } finally { restore.forEach((f) => f()); }
  return counts;
}

/**
 * GPU time between two points of the queue, for work without a pass of its own (texture copies).
 * Brackets `body` with two empty compute passes that only write timestamps. A few milliseconds of
 * ballast are queued first: without it the GPU runs dry between small submits and the span measures
 * how fast the CPU submits instead of how long the GPU works.
 */
export class GpuSpan {
  private readonly set: GPUQuerySet;
  private readonly resolve: GPUBuffer;
  private readonly read: GPUBuffer;
  private readonly ballast: GPUComputePipeline;
  private readonly ballastGroup: GPUBindGroup;
  /** GPU time of the ballast in the latest measurement; must exceed the CPU time that `body` needs to submit. */
  ballastMs = 0;
  constructor(private readonly device: GPUDevice) {
    this.set = device.createQuerySet({ type: 'timestamp', count: 3 });
    this.resolve = device.createBuffer({ size: 24, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    this.read = device.createBuffer({ size: 24, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    this.ballast = device.createComputePipeline({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: `@group(0) @binding(0) var<storage, read_write> b: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) i: vec3u) { var v = f32(i.x); for (var k = 0; k < 60000; k++) { v = sin(v * 1.3 + 0.1); } b[i.x] = v; }` }),
      },
    });
    const buffer = device.createBuffer({ size: 4 * 64 * 8192, usage: GPUBufferUsage.STORAGE });
    this.ballastGroup = device.createBindGroup({ layout: this.ballast.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer } }] });
  }
  async measure(body: () => void): Promise<number> {
    const { device } = this;
    const first = device.createCommandEncoder();
    const heavy = first.beginComputePass({ timestampWrites: { querySet: this.set, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 0 } });
    heavy.setPipeline(this.ballast);
    heavy.setBindGroup(0, this.ballastGroup);
    heavy.dispatchWorkgroups(8192);
    heavy.end();
    device.queue.submit([first.finish()]);
    body();
    const last = device.createCommandEncoder();
    last.beginComputePass({ timestampWrites: { querySet: this.set, beginningOfPassWriteIndex: 1 } }).end();
    last.resolveQuerySet(this.set, 0, 3, this.resolve, 0);
    last.copyBufferToBuffer(this.resolve, 0, this.read, 0, 24);
    device.queue.submit([last.finish()]);
    await this.read.mapAsync(GPUMapMode.READ);
    const [a, b, start] = new BigUint64Array(this.read.getMappedRange().slice(0));
    this.ballastMs = Number(a - start) / 1e6;
    this.read.unmap();
    return Number(b - a) / 1e6;
  }
  /**
   * Cost of one call of each candidate in milliseconds. Candidates are measured in turn, round after round, so that
   * clock changes and other processes on the GPU hit all of them alike; the result is the 10th percentile of the
   * difference between `many` calls and one call, divided by `many - 1`, so fixed overhead cancels out.
   */
  async compare(candidates: Record<string, () => void>, rounds = 60, many = 17): Promise<Record<string, number>> {
    const names = Object.keys(candidates);
    const one: Record<string, number[]> = {}, lot: Record<string, number[]> = {};
    for (const n of names) { one[n] = []; lot[n] = []; }
    for (let r = 0; r < rounds + 5; r++) for (const n of names) {
      const a = await this.measure(candidates[n]);
      const b = await this.measure(() => { for (let i = 0; i < many; i++) candidates[n](); });
      if (r >= 5) { one[n].push(a); lot[n].push(b); }
    }
    const low = (v: number[]): number => v.sort((x, y) => x - y)[Math.floor(v.length * 0.1)];
    return Object.fromEntries(names.map((n) => [n, (low(lot[n]) - low(one[n])) / (many - 1)]));
  }
}
