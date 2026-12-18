/**
 * Device creation. The simulation runs in raw WGSL compute and three.js renders
 * on the very same GPUDevice, so textures are shared without any copies.
 */
export interface Gpu {
  adapter: GPUAdapter;
  device: GPUDevice;
  info: GPUAdapterInfo;
  timestamps: boolean;
}

export class GpuUnsupportedError extends Error {}

/**
 * Features asked for where the adapter has them: float32-filterable (required), timestamps for the adaptive
 * resolution, BC for the textures of stones and plants, and what three.js looks at (formats, clip distances,
 * depth32float-stencil8, core-features-and-limits for full WebGPU instead of the compatibility mode).
 */
const WANTED: GPUFeatureName[] = [
  'float32-filterable', 'float32-blendable', 'timestamp-query', 'texture-compression-bc', 'texture-compression-bc-sliced-3d',
  'rg11b10ufloat-renderable', 'depth32float-stencil8', 'depth-clip-control', 'clip-distances', 'indirect-first-instance',
  'bgra8unorm-storage', 'dual-source-blending', 'texture-formats-tier1', 'texture-formats-tier2', 'core-features-and-limits',
] as GPUFeatureName[];

export async function createGpu(): Promise<Gpu> {
  if (!navigator.gpu) throw new GpuUnsupportedError('webgpu-missing');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new GpuUnsupportedError('adapter-missing');
  if (!adapter.features.has('float32-filterable')) throw new GpuUnsupportedError('float32-filterable-missing');

  // Only the features Swash or three.js use, as the WebGPU spec advises: a feature enabled but unused (shader-f16,
  // subgroups) only adds paths through the browser's shader translation and the driver that nothing here needs.
  const features = WANTED.filter((f) => adapter.features.has(f));
  const L = adapter.limits;
  const device = await adapter.requestDevice({
    label: 'swash',
    requiredFeatures: features,
    requiredLimits: {
      maxTextureDimension2D: Math.min(L.maxTextureDimension2D, 16384),
      maxBufferSize: L.maxBufferSize,
      maxStorageBufferBindingSize: L.maxStorageBufferBindingSize,
      maxStorageTexturesPerShaderStage: Math.min(L.maxStorageTexturesPerShaderStage, 8),
      maxSampledTexturesPerShaderStage: Math.min(L.maxSampledTexturesPerShaderStage, 48),
      maxSamplersPerShaderStage: L.maxSamplersPerShaderStage,
      maxColorAttachmentBytesPerSample: Math.min(L.maxColorAttachmentBytesPerSample, 64),
      maxComputeInvocationsPerWorkgroup: L.maxComputeInvocationsPerWorkgroup,
      maxComputeWorkgroupSizeX: L.maxComputeWorkgroupSizeX,
      maxComputeWorkgroupSizeY: L.maxComputeWorkgroupSizeY,
      maxInterStageShaderVariables: L.maxInterStageShaderVariables,
    },
  });
  return { adapter, device, info: adapter.info, timestamps: device.features.has('timestamp-query') };
}
