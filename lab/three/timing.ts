/** GPU time of single three.js passes. Needs `trackTimestamp: true` and the feature timestamp-query. */
import type { WebGPURenderer } from 'three/webgpu';

export class PassTimes {
  /** Smoothed milliseconds per label. */
  readonly ms = new Map<string, number>();
  private labels = new Map<string, string>();
  private waiting = false;

  constructor(private readonly renderer: WebGPURenderer) {}

  private get pool(): { queryOffsets: Map<string, number>; timestamps: Map<string, number> } | undefined {
    return (this.renderer.backend as unknown as { timestampQueryPool: Record<string, never> }).timestampQueryPool.render;
  }

  /** Call right after a render(): everything recorded since the last call gets this label. */
  label(name: string): void {
    // Frames that are drawn while a read-back is pending are not measured, but their passes must be ticked off:
    // the next label would collect them otherwise.
    for (const key of this.pool?.queryOffsets.keys() ?? []) if (!this.labels.has(key)) this.labels.set(key, this.waiting ? '' : name);
  }

  /** Call once at the end of a frame. Also keeps the query pool of three.js (2048 entries) from running full. */
  collect(): void {
    if (!this.pool || this.waiting) return;
    this.waiting = true;
    const labels = this.labels;
    this.labels = new Map();
    void this.renderer.resolveTimestampsAsync('render').then(() => {
      const sum = new Map<string, number>();
      for (const [key, name] of labels) {
        const ms = this.pool!.timestamps.get(key);
        if (name && ms !== undefined) sum.set(name, (sum.get(name) ?? 0) + ms);
      }
      for (const [name, ms] of sum) this.ms.set(name, (this.ms.get(name) ?? ms) * 0.9 + ms * 0.1);
    }).finally(() => { this.waiting = false; });
  }
}
