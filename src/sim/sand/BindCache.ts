/** Reuses bind groups as long as a kernel sees the same resources. */
import { Kernel, type KernelGroup, type Resource } from '../../gpu/kernel.ts';

const ids = new WeakMap<object, number>();
let next = 1;
function idOf(r: object): number {
  let id = ids.get(r);
  if (!id) ids.set(r, (id = next++));
  return id;
}

export class BoundKernel {
  readonly kernel: Kernel;
  private readonly groups = new Map<string, KernelGroup>();

  constructor(device: GPUDevice, label: string, code: string, entry: string) {
    this.kernel = new Kernel(device, { label, code, entry });
  }

  private bind(resources: Record<string, Resource>): KernelGroup {
    let key = '';
    for (const name in resources) key += `${idOf(resources[name])},`;
    let g = this.groups.get(key);
    if (!g) {
      // Resources come in a handful of ping-pong combinations; anything beyond that was replaced.
      if (this.groups.size > 32) this.groups.clear();
      this.groups.set(key, (g = this.kernel.group(resources)));
    }
    return g;
  }

  /** Sizes are in invocations. */
  run(pass: GPUComputePassEncoder, resources: Record<string, Resource>, x: number, y = 1): void {
    this.kernel.dispatch(pass, this.bind(resources), x, y);
  }

  runIndirect(pass: GPUComputePassEncoder, resources: Record<string, Resource>, args: GPUBuffer): void {
    pass.setPipeline(this.kernel.pipeline);
    pass.setBindGroup(0, this.bind(resources).value);
    pass.dispatchWorkgroupsIndirect(args, 0);
  }
}
