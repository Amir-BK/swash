/** GPU timestamps for raw compute and render passes, smoothed per label. */
const MAX = 64;

export class Profiler {
  readonly ms = new Map<string, number>();
  /** Called with the raw GPU milliseconds of each frame whose timestamps arrive: its passes and the latest noted values. */
  onFrame?: (ms: number) => void;
  /** The latest of each value noted from elsewhere, unsmoothed. */
  private readonly latest = new Map<string, number>();
  private readonly set?: GPUQuerySet;
  private readonly resolve?: GPUBuffer;
  private readonly staging: { buf: GPUBuffer; busy: boolean }[] = [];
  private labels: string[] = [];
  private readonly noted = new Set<string>();

  constructor(private readonly device: GPUDevice, enabled: boolean) {
    if (!enabled) return;
    this.set = device.createQuerySet({ type: 'timestamp', count: MAX * 2 });
    this.resolve = device.createBuffer({ size: MAX * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    for (let i = 0; i < 3; i++) this.staging.push({ buf: device.createBuffer({ size: MAX * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }), busy: false });
  }

  /** Spread into a pass descriptor: encoder.beginComputePass({ label, ...profiler.pass(label) }) */
  pass(label: string): { timestampWrites?: GPUComputePassTimestampWrites } {
    if (!this.set || this.labels.length >= MAX) return {};
    const i = this.labels.push(label) - 1;
    return { timestampWrites: { querySet: this.set, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 } };
  }

  /** Feed a value that was measured elsewhere, in milliseconds. */
  note(label: string, ms: number): void {
    this.noted.add(label);
    this.latest.set(label, ms);
    this.ms.set(label, (this.ms.get(label) ?? ms) * 0.9 + ms * 0.1);
  }

  /** Call once per frame with the last encoder, then the returned function after submit. */
  endFrame(encoder: GPUCommandEncoder): (() => void) | null {
    const labels = this.labels;
    this.labels = [];
    if (!this.set || !this.resolve || !labels.length) return null;
    const slot = this.staging.find((s) => !s.busy);
    if (!slot) return null;
    encoder.resolveQuerySet(this.set, 0, labels.length * 2, this.resolve, 0);
    encoder.copyBufferToBuffer(this.resolve, 0, slot.buf, 0, labels.length * 16);
    slot.busy = true;
    return () => {
      slot.buf.mapAsync(GPUMapMode.READ).then(() => {
        const t = new BigInt64Array(slot.buf.getMappedRange());
        const sum = new Map<string, number>();
        labels.forEach((l, i) => sum.set(l, (sum.get(l) ?? 0) + Number(t[i * 2 + 1] - t[i * 2]) / 1e6));
        let frame = 0;
        for (const [l, v] of sum) { this.ms.set(l, (this.ms.get(l) ?? v) * 0.9 + v * 0.1); frame += v; }
        for (const v of this.latest.values()) frame += v;
        // Passes that no longer run fade out instead of counting for ever.
        for (const [l, v] of this.ms) if (!sum.has(l) && !this.noted.has(l)) { if (v < 1e-3) this.ms.delete(l); else this.ms.set(l, v * 0.9); }
        slot.buf.unmap();
        slot.busy = false;
        this.onFrame?.(frame);
      }, () => { slot.busy = false; });
    };
  }
}
