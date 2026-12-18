/**
 * Thin compute wrapper. Bindings are declared in WGSL only; the kernel parses
 * `@group(G) @binding(B) var... name` and lets callers bind by name:
 *
 *   const k = new Kernel(device, { label: 'blur', code });
 *   const g = k.group({ P: params, src: texA, dst: texB });
 *   k.dispatch(pass, g, size, size);          // sizes are in invocations
 *
 * Pipelines are compiled asynchronously (createComputePipelineAsync), which Chrome's Dawn does on worker threads.
 * Synchronous creation compiles on the GPU process's main thread, the one that also draws the browser itself: Swash
 * asks for over a hundred pipelines while it loads, seconds of compiler time even on a fast machine, and a browser
 * whose GPU thread stands still that long freezes or is reset by its watchdog (see docs/notes/gpu-load.md). Bind groups
 * of the default layout need the compiled pipeline, so group() hands out a KernelGroup that becomes a GPUBindGroup at
 * its first dispatch. A kernel dispatched before it is compiled falls back to the synchronous path, with the same
 * result; await compiled(device) first to avoid that.
 */
import { UniformStruct } from './struct.ts';

export type Resource = GPUBuffer | GPUTexture | GPUTextureView | GPUSampler | UniformStruct<any>;

export interface KernelDesc {
  label: string;
  code: string;
  entry?: string;
  constants?: Record<string, number>;
}

const BINDING = /@group\((\d+)\)\s*@binding\((\d+)\)\s*var(?:<[^>]+>)?\s+([A-Za-z_]\w*)\s*:\s*([^;]+);/g;

const moduleCache = new WeakMap<GPUDevice, Map<string, GPUShaderModule>>();

export function compileModule(device: GPUDevice, label: string, code: string): GPUShaderModule {
  let cache = moduleCache.get(device);
  if (!cache) moduleCache.set(device, (cache = new Map()));
  let mod = cache.get(code);
  if (mod) return mod;
  mod = device.createShaderModule({ label, code });
  cache.set(code, mod);
  void mod.getCompilationInfo().then((info) => {
    for (const m of info.messages) {
      const line = code.split('\n')[m.lineNum - 1] ?? '';
      const text = `[wgsl ${label}] ${m.type} ${m.lineNum}:${m.linePos} ${m.message}\n    ${line.trim()}`;
      if (m.type === 'error') console.error(text);
      else console.warn(text);
    }
  });
  return mod;
}

export function toBinding(r: Resource): GPUBindingResource {
  if (r instanceof UniformStruct) return { buffer: r.buffer };
  if (r instanceof GPUBuffer) return { buffer: r };
  if (r instanceof GPUTexture) return r.createView(r.mipLevelCount > 1 && (r as any).__storageMip !== undefined ? { baseMipLevel: (r as any).__storageMip, mipLevelCount: 1 } : {});
  return r;
}

/** Entry points only "see" the bindings they use; mirror that for auto layouts. */
function usedBindings(code: string, entry: string): { group: number; binding: number; name: string }[] {
  const clean = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const all = [...clean.matchAll(BINDING)].map((m) => ({ group: +m[1], binding: +m[2], name: m[3] }));
  // Collect function bodies and walk the call graph from the entry point.
  const bodies = new Map<string, string>();
  const re = /\bfn\s+([A-Za-z_]\w*)\s*\(/g;
  for (let m = re.exec(clean); m; m = re.exec(clean)) {
    const open = clean.indexOf('{', m.index);
    let depth = 0;
    let i = open;
    for (; i < clean.length; i++) {
      if (clean[i] === '{') depth++;
      else if (clean[i] === '}' && --depth === 0) break;
    }
    bodies.set(m[1], clean.slice(m.index, i + 1));
  }
  const seen = new Set<string>();
  const names = new Set<string>();
  const walk = (fn: string) => {
    if (seen.has(fn)) return;
    seen.add(fn);
    const body = bodies.get(fn);
    if (!body) return;
    for (const id of body.match(/[A-Za-z_]\w*/g) ?? []) {
      names.add(id);
      if (bodies.has(id)) walk(id);
    }
  };
  walk(entry);
  return all.filter((b) => names.has(b.name));
}

// ------------------------------------------------------------------------------------------- compiling

/** Pipelines of a device still being compiled. */
const compiling = new WeakMap<GPUDevice, Set<Promise<unknown>>>();
/** Kernels that had to be compiled synchronously because they ran before their pipeline was ready. */
let fallbacks = 0;

/** Starts an asynchronous compile and keeps it until it is done, for compiled(). */
export function track<T>(device: GPUDevice, pending: Promise<T>): Promise<T> {
  let set = compiling.get(device);
  if (!set) compiling.set(device, (set = new Set()));
  const entry = pending.finally(() => set.delete(entry));
  set.add(entry);
  return pending;
}

/** Resolves once every pipeline asked for on `device` so far is compiled (or failed, which is reported). */
export async function compiled(device: GPUDevice): Promise<void> {
  for (let set = compiling.get(device); set && set.size > 0; set = compiling.get(device)) {
    await Promise.allSettled([...set]);
  }
}

/** How many kernels were compiled synchronously so far: none, where the loading waits for compiled(). */
export function syncCompiles(): number { return fallbacks; }

/**
 * A render pipeline compiled on the side, as the kernels' are. The function gives the pipeline, compiled
 * synchronously if it is not ready yet, and from then on always the same one: bind groups of the default layout
 * only fit the pipeline they were made for.
 */
export function renderPipeline(device: GPUDevice, descriptor: GPURenderPipelineDescriptor): () => GPURenderPipeline {
  let pipeline: GPURenderPipeline | null = null;
  void track(device, device.createRenderPipelineAsync(descriptor)).then(
    (p) => { pipeline ??= p; },
    (error: unknown) => { console.error(`[gpu] pipeline ${descriptor.label}:`, error instanceof Error ? error.message : error); },
  );
  return () => {
    if (!pipeline) {
      fallbacks++;
      pipeline = device.createRenderPipeline(descriptor);
    }
    return pipeline;
  };
}

/**
 * From now on, a pipeline that `device` creates synchronously is named in the console (once per label). Called when
 * the load is done: after that, each one stops the GPU process in the frame that needs it, a hitch the visitor sees
 * (the bucket, once made only when the controls started, stopped the picture for 0.2 to 0.5 s at its first use).
 * What can appear later is made while loading, so that compiled() and View.compile() cover it; this finds what is not.
 */
export function reportLateCompiles(device: GPUDevice): void {
  const told = new Set<string>();
  const tell = (kind: string, label: string | undefined): void => {
    const name = label || '(no label)';
    if (told.has(name)) return;
    told.add(name);
    console.warn(`[gpu] ${kind} pipeline ${name} compiled synchronously after loading: a hitch at its first use; make it while loading`);
  };
  const render = device.createRenderPipeline.bind(device);
  const compute = device.createComputePipeline.bind(device);
  device.createRenderPipeline = (d) => { tell('render', d.label); return render(d); };
  device.createComputePipeline = (d) => { tell('compute', d.label); return compute(d); };
}

// ------------------------------------------------------------------------------------------- start-up work

/**
 * Work that constructors would submit at once (bakes, resets): while a load holds the device (holdStartup), it
 * waits in order until release() has the pipelines compiled, then each piece runs and is awaited on its own, so
 * that no single submission keeps a slow GPU busy for long. Any kernel dispatched in between runs what waits first,
 * so the order of the work on the queue stays the same. Without a load it runs at once.
 */
interface Startup { jobs: { label: string; run: () => void }[]; running: boolean }
const startups = new WeakMap<GPUDevice, Startup>();

export function startup(device: GPUDevice, label: string, run: () => void): void {
  const s = startups.get(device);
  if (s && !s.running) s.jobs.push({ label, run });
  else run();
}

/** Runs what waits, synchronously. */
function drain(device: GPUDevice): void {
  const s = startups.get(device);
  if (!s || s.running || s.jobs.length === 0) return;
  s.running = true;
  try { for (let job = s.jobs.shift(); job; job = s.jobs.shift()) job.run(); } finally { s.running = false; }
}

export interface StartupHold {
  /**
   * Waits for the pipelines asked for so far, then runs the waiting work piece by piece, each awaited. A lost device
   * ends it early; the work left is dropped then.
   */
  settle(): Promise<void>;
  /** Settles and lets later work run at once again. */
  release(): Promise<void>;
}

export function holdStartup(device: GPUDevice): StartupHold {
  const s: Startup = { jobs: [], running: false };
  startups.set(device, s);
  let lost = false;
  void device.lost.then(() => { lost = true; });
  const settle = async (): Promise<void> => {
    await compiled(device);
    while (s.jobs.length > 0 && !lost) {
      const job = s.jobs.shift()!;
      s.running = true;
      try { job.run(); } finally { s.running = false; }
      await device.queue.onSubmittedWorkDone();
      // Pipelines the piece asked for itself.
      await compiled(device);
    }
    if (lost) s.jobs.length = 0;
  };
  return {
    settle,
    release: async () => {
      await settle();
      if (startups.get(device) === s) startups.delete(device);
    },
  };
}

/** A bind group of a kernel's default layout, made at its first use; see Kernel.group(). */
export class KernelGroup {
  private bound: GPUBindGroup | null = null;

  constructor(private readonly kernel: Kernel, private readonly index: number, private readonly entries: GPUBindGroupEntry[]) {}

  /** The GPUBindGroup, for pass.setBindGroup(). Needs the kernel's pipeline: compiled synchronously if not ready. */
  get value(): GPUBindGroup {
    this.bound ??= this.kernel.device.createBindGroup({ label: this.kernel.label, layout: this.kernel.pipeline.getBindGroupLayout(this.index), entries: this.entries });
    return this.bound;
  }
}

export class Kernel {
  readonly label: string;
  /** Resolves when the pipeline is compiled. */
  readonly ready: Promise<void>;
  private readonly bindings: { group: number; binding: number; name: string }[];
  private readonly wg: [number, number, number];
  private readonly descriptor: GPUComputePipelineDescriptor;
  private compiledPipeline: GPUComputePipeline | null = null;

  constructor(readonly device: GPUDevice, desc: KernelDesc) {
    const entry = desc.entry ?? 'main';
    this.label = desc.label;
    this.bindings = usedBindings(desc.code, entry);
    const wg = new RegExp(`@workgroup_size\\(([^)]*)\\)[\\s\\S]{0,40}?fn\\s+${entry}\\b`).exec(desc.code);
    const dims = (wg?.[1] ?? '1').split(',').map((s) => parseInt(s, 10) || 1);
    this.wg = [dims[0] ?? 1, dims[1] ?? 1, dims[2] ?? 1];
    this.descriptor = {
      label: desc.label,
      layout: 'auto',
      compute: { module: compileModule(device, desc.label, desc.code), entryPoint: entry, constants: desc.constants },
    };
    this.ready = track(device, device.createComputePipelineAsync(this.descriptor)).then(
      // The first pipeline stays: bind groups of the default layout only fit the pipeline they were made for.
      (pipeline) => { this.compiledPipeline ??= pipeline; },
      (error: unknown) => { console.error(`[gpu] kernel ${desc.label}:`, error instanceof Error ? error.message : error); },
    );
  }

  /** The compiled pipeline; compiled synchronously, on the GPU process's main thread, if it is not ready yet. */
  get pipeline(): GPUComputePipeline {
    if (!this.compiledPipeline) {
      fallbacks++;
      this.compiledPipeline = this.device.createComputePipeline(this.descriptor);
    }
    return this.compiledPipeline;
  }

  /** Binds by name for `group` (default 0). Extra names are ignored so maps can be shared. */
  group(resources: Record<string, Resource>, group = 0): KernelGroup {
    const entries = this.bindings.filter((b) => b.group === group).map((b) => {
      const r = resources[b.name];
      if (!r) throw new Error(`Kernel "${this.label}": missing resource "${b.name}"`);
      return { binding: b.binding, resource: toBinding(r) };
    });
    return new KernelGroup(this, group, entries);
  }

  /** Dispatch enough workgroups to cover the given number of invocations. */
  dispatch(pass: GPUComputePassEncoder, groups: KernelGroup | KernelGroup[], x: number, y = 1, z = 1): void {
    drain(this.device);
    pass.setPipeline(this.pipeline);
    if (Array.isArray(groups)) groups.forEach((g, i) => pass.setBindGroup(i, g.value));
    else pass.setBindGroup(0, groups.value);
    pass.dispatchWorkgroups(Math.ceil(x / this.wg[0]), Math.ceil(y / this.wg[1]), Math.ceil(z / this.wg[2]));
  }
}
