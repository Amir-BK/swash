/**
 * Non-blocking GPU to CPU readback. `copy()` queues a copy into a free staging
 * buffer; `latest` holds the most recent result (typically 1 to 3 frames old).
 * When every staging buffer is in flight the request is skipped, never stalled.
 */
export class Readback {
  latest: ArrayBuffer | null = null;
  /** Tag passed to copy() for the data in `latest`. */
  latestTag = -1;
  private readonly slots: { buf: GPUBuffer; busy: boolean }[];
  private seq = 0;
  private done = -1;

  constructor(private readonly device: GPUDevice, readonly size: number, label = 'readback', count = 4) {
    this.slots = Array.from({ length: count }, (_, i) => ({
      buf: device.createBuffer({ label: `${label}.${i}`, size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
      busy: false,
    }));
  }

  /** Encode the copy, then call the returned function after queue.submit(). */
  copy(encoder: GPUCommandEncoder, src: GPUBuffer, tag = 0, bytes = this.size): (() => void) | null {
    const slot = this.slots.find((s) => !s.busy);
    if (!slot) return null;
    slot.busy = true;
    encoder.copyBufferToBuffer(src, 0, slot.buf, 0, bytes);
    const seq = this.seq++;
    return () => {
      slot.buf.mapAsync(GPUMapMode.READ, 0, bytes).then(() => {
        if (seq > this.done) {
          this.done = seq;
          this.latest = slot.buf.getMappedRange(0, bytes).slice(0);
          this.latestTag = tag;
        }
        slot.buf.unmap();
        slot.busy = false;
      }, () => { slot.busy = false; });
    };
  }
}
