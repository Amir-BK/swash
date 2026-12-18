/** One-off read of a whole single-channel float texture, for start-up and tests. Waits for the GPU. */
export async function downloadFloats(device: GPUDevice, texture: GPUTexture, channels = 1): Promise<Float32Array> {
  const { width, height } = texture;
  const row = Math.ceil((width * 4 * channels) / 256) * 256;
  const buffer = device.createBuffer({ label: 'download', size: row * height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const encoder = device.createCommandEncoder({ label: 'download' });
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: row }, [width, height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const all = new Float32Array(buffer.getMappedRange());
  const out = new Float32Array(width * height * channels);
  for (let y = 0; y < height; y++) out.set(all.subarray((y * row) / 4, (y * row) / 4 + width * channels), y * width * channels);
  buffer.unmap();
  buffer.destroy();
  return out;
}
