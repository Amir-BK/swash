/** Compares what the graphics chip reads from our BC7 blocks with the software decoder. */
// @ts-expect-error three ships this module without typings
import { read } from 'three/addons/libs/ktx-parse.module.js';
import { ZSTDDecoder } from 'three/addons/libs/zstddec.module.js';
import { decodeBc7 } from '../../src/world/rocks/bc7.ts';

export interface BlockReport { file: string; levels: number; texels: number; different: number; largest: number; modes: Record<string, number> }

export async function verifyBlocks(device: GPUDevice, url: string): Promise<BlockReport> {
  const zstd = new ZSTDDecoder();
  await zstd.init();
  const file = read(new Uint8Array(await (await fetch(url)).arrayBuffer()));
  const report: BlockReport = { file: url.split('/').pop()!, levels: 0, texels: 0, different: 0, largest: 0, modes: {} };
  const module = device.createShaderModule({ code: /* wgsl */`
@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(image);
  if (any(id.xy >= size)) { return; }
  out[id.y * size.x + id.x] = pack4x8unorm(textureLoad(image, id.xy, 0));
}` });
  const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module } });
  for (const [level, data] of (file.levels as { levelData: Uint8Array; uncompressedByteLength: number }[]).entries()) {
    const width = Math.max(1, file.pixelWidth >> level), height = Math.max(1, file.pixelHeight >> level);
    if (width % 4 || height % 4) break;
    const blocks = new Uint8Array(zstd.decode(data.levelData, data.uncompressedByteLength));
    for (let i = 0; i < blocks.length; i += 16) {
      const mode = `mode ${Math.log2(blocks[i] & -blocks[i])}`;
      report.modes[mode] = (report.modes[mode] ?? 0) + 1;
    }
    const texture = device.createTexture({ size: [width, height], format: 'bc7-rgba-unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture }, blocks, { bytesPerRow: (width / 4) * 16, rowsPerImage: height / 4 }, [width, height]);
    const bytes = width * height * 4;
    const out = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const back = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: texture.createView() }, { binding: 1, resource: { buffer: out } }] }));
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    pass.end();
    enc.copyBufferToBuffer(out, 0, back, 0, bytes);
    device.queue.submit([enc.finish()]);
    await back.mapAsync(GPUMapMode.READ);
    const chip = new Uint8Array(back.getMappedRange());
    const soft = decodeBc7(blocks, width, height);
    for (let i = 0; i < bytes; i++) {
      const d = Math.abs(chip[i] - soft[i]);
      if (d) report.different++;
      if (d > report.largest) report.largest = d;
    }
    report.texels += width * height;
    report.levels++;
    back.unmap();
    for (const x of [texture, out, back]) x.destroy();
  }
  return report;
}
