/** Profiler that keeps every sample, because other programs share the GPU: only minimum and median mean something. */
import { Profiler } from '../../src/gpu/profiler.ts';

const MAX = 64;

export class SampleProfiler extends Profiler {
  readonly samples = new Map<string, number[]>();
  private readonly queries: GPUQuerySet;
  private readonly target: GPUBuffer;
  private readonly slots: { buf: GPUBuffer; busy: boolean }[];
  private names: string[] = [];

  constructor(private readonly dev: GPUDevice) {
    super(dev, false);
    this.queries = dev.createQuerySet({ type: 'timestamp', count: MAX * 2 });
    this.target = dev.createBuffer({ size: MAX * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    this.slots = Array.from({ length: 6 }, () => ({ buf: dev.createBuffer({ size: MAX * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }), busy: false }));
  }

  override pass(label: string): { timestampWrites?: GPUComputePassTimestampWrites } {
    if (this.names.length >= MAX) return {};
    const i = this.names.push(label) - 1;
    return { timestampWrites: { querySet: this.queries, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 } };
  }

  override endFrame(encoder: GPUCommandEncoder): (() => void) | null {
    const names = this.names;
    this.names = [];
    const slot = this.slots.find((s) => !s.busy);
    if (!slot || !names.length) return null;
    encoder.resolveQuerySet(this.queries, 0, names.length * 2, this.target, 0);
    encoder.copyBufferToBuffer(this.target, 0, slot.buf, 0, names.length * 16);
    slot.busy = true;
    return () => {
      void slot.buf.mapAsync(GPUMapMode.READ).then(() => {
        const t = new BigInt64Array(slot.buf.getMappedRange());
        const sum = new Map<string, number>();
        names.forEach((n, i) => sum.set(n, (sum.get(n) ?? 0) + Number(t[i * 2 + 1] - t[i * 2]) / 1e6));
        for (const [n, v] of sum) { const list = this.samples.get(n) ?? []; list.push(v); this.samples.set(n, list); }
        slot.buf.unmap();
        slot.busy = false;
      });
    };
  }

  clear(): void { this.samples.clear(); }

  report(): Record<string, { min: number; median: number; n: number }> {
    const out: Record<string, { min: number; median: number; n: number }> = {};
    for (const [name, list] of this.samples) {
      const s = [...list].sort((a, b) => a - b);
      out[name] = { min: +s[0].toFixed(4), median: +s[s.length >> 1].toFixed(4), n: s.length };
    }
    return out;
  }
}
