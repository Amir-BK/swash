/** The tiling pattern of torn water, see veil.wgsl. Computed once at start. */
import { Kernel, startup } from '../../gpu/kernel.ts';
import code from './veil.wgsl?raw';

export const VEIL_SIZE = 512;

export function veilTexture(device: GPUDevice): GPUTexture {
  const mips = Math.log2(VEIL_SIZE) + 1;
  const texture = device.createTexture({
    label: 'spray.veil', size: [VEIL_SIZE, VEIL_SIZE], format: 'rgba8unorm', mipLevelCount: mips,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const level = (i: number): GPUTextureView => texture.createView({ baseMipLevel: i, mipLevelCount: 1 });
  const make = new Kernel(device, { label: 'spray.veil', code, entry: 'veil_make' });
  const shrink = new Kernel(device, { label: 'spray.veilMip', code, entry: 'veil_shrink' });
  startup(device, 'spray.veil', () => {
    const encoder = device.createCommandEncoder({ label: 'spray.veil' });
    const pass = encoder.beginComputePass();
    make.dispatch(pass, make.group({ veilOut: level(0) }), VEIL_SIZE, VEIL_SIZE);
    for (let i = 1; i < mips; i++) shrink.dispatch(pass, shrink.group({ veilIn: level(i - 1), veilOut: level(i) }), VEIL_SIZE >> i, VEIL_SIZE >> i);
    pass.end();
    device.queue.submit([encoder.finish()]);
  });
  return texture;
}
