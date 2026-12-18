import { ExternalTexture, FloatType, HalfFloatType, UnsignedByteType, LinearFilter, LinearMipmapLinearFilter, NearestFilter, RGBAFormat, RGFormat, RedFormat, ClampToEdgeWrapping, RepeatWrapping } from 'three/webgpu';
import type { Texture } from 'three/webgpu';

export interface TexDesc {
  label: string;
  width: number;
  height?: number;
  layers?: number;
  format: GPUTextureFormat;
  mips?: number;
  /** Adds RENDER_ATTACHMENT usage. */
  renderable?: boolean;
  /** Defaults to true. Turn off for formats without storage support. */
  storage?: boolean;
}

export function makeTexture(device: GPUDevice, d: TexDesc): GPUTexture {
  let usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST;
  if (d.storage !== false) usage |= GPUTextureUsage.STORAGE_BINDING;
  if (d.renderable) usage |= GPUTextureUsage.RENDER_ATTACHMENT;
  return device.createTexture({
    label: d.label,
    size: [d.width, d.height ?? d.width, d.layers ?? 1],
    format: d.format,
    mipLevelCount: d.mips ?? 1,
    usage,
  });
}

/** Two textures that swap roles each step: read from `.read`, write to `.write`. */
export class PingPong {
  readonly a: GPUTexture;
  readonly b: GPUTexture;
  flipped = false;
  constructor(device: GPUDevice, d: TexDesc) {
    this.a = makeTexture(device, { ...d, label: `${d.label}.a` });
    this.b = makeTexture(device, { ...d, label: `${d.label}.b` });
  }
  get read(): GPUTexture { return this.flipped ? this.b : this.a; }
  get write(): GPUTexture { return this.flipped ? this.a : this.b; }
  swap(): void { this.flipped = !this.flipped; }
  destroy(): void { this.a.destroy(); this.b.destroy(); }
}

const TYPE: Partial<Record<GPUTextureFormat, [format: number, type: number]>> = {
  r32float: [RedFormat, FloatType],
  rg32float: [RGFormat, FloatType],
  rgba32float: [RGBAFormat, FloatType],
  r16float: [RedFormat, HalfFloatType],
  rg16float: [RGFormat, HalfFloatType],
  rgba16float: [RGBAFormat, HalfFloatType],
  rgba8unorm: [RGBAFormat, UnsignedByteType],
  r8unorm: [RedFormat, UnsignedByteType],
};

/**
 * Expose a raw GPUTexture to three.js materials without copying. Arrays and depth
 * textures are recognised; depth is meant to be read with textureLoad.
 */
export function wrapTexture(tex: GPUTexture, opts: { filter?: 'linear' | 'nearest'; wrap?: 'clamp' | 'repeat'; anisotropy?: number } = {}): Texture {
  const t = new ExternalTexture(tex as never) as unknown as Texture;
  const ft = TYPE[tex.format];
  if (ft) { t.format = ft[0] as never; t.type = ft[1] as never; }
  const depth = tex.format.startsWith('depth');
  if (depth) Object.assign(t, { isDepthTexture: true, compareFunction: null });
  if (tex.depthOrArrayLayers > 1) Object.assign(t, { isArrayTexture: true });
  const linear = !depth && (opts.filter ?? 'linear') === 'linear';
  t.magFilter = linear ? LinearFilter : NearestFilter;
  t.minFilter = linear ? (tex.mipLevelCount > 1 ? LinearMipmapLinearFilter : LinearFilter) : NearestFilter;
  const w = opts.wrap === 'repeat' ? RepeatWrapping : ClampToEdgeWrapping;
  t.wrapS = w; t.wrapT = w;
  if (opts.anisotropy) t.anisotropy = opts.anisotropy;
  t.generateMipmaps = false;
  t.flipY = false;
  t.name = tex.label;
  (t as any).image = { width: tex.width, height: tex.height };
  t.needsUpdate = true;
  return t;
}
