/** KTX2 files with ready-made BC7 blocks: no transcoder, straight to the GPU. */
import {
  ClampToEdgeWrapping, DataTexture, LinearFilter, LinearMipmapLinearFilter, RepeatWrapping, RGBAFormat, SRGBColorSpace, UnsignedByteType,
  type CompressedTexture, type Texture, type WebGPURenderer,
} from 'three/webgpu';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { decodeBc7 } from './bc7.ts';

interface Level { data: Uint8Array; width: number; height: number }

export class TextureReader {
  private readonly loader: KTX2Loader;
  /** The chip reads BC7 itself. Otherwise the blocks are unpacked to RGBA8 at half the resolution. */
  readonly native: boolean;

  constructor(private readonly renderer: WebGPURenderer, private readonly anisotropy: number, forceFallback = false) {
    this.loader = new KTX2Loader().detectSupport(renderer);
    this.native = !forceFallback && renderer.hasFeature('texture-compression-bc');
  }

  /** Uploads at once, so the first picture with the object does not stall. */
  async read(name: string, file: ArrayBuffer, repeat = false): Promise<Texture> {
    let texture: Texture = await new Promise<CompressedTexture>((done, fail) => this.loader.parse(file, done, fail));
    const compressed = (texture as CompressedTexture).isCompressedTexture === true;
    if (compressed && !this.native) texture = unpack(texture as CompressedTexture);
    texture.name = name;
    texture.wrapS = texture.wrapT = repeat ? RepeatWrapping : ClampToEdgeWrapping;
    texture.magFilter = LinearFilter;
    texture.minFilter = LinearMipmapLinearFilter;
    texture.anisotropy = this.anisotropy;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    this.renderer.initTexture(texture);
    forgetPixels(texture);
    return texture;
  }

  dispose(): void { this.loader.dispose(); }
}

/** RGBA8 copy without the largest level: a quarter of the texels at four times the bytes is the same memory as BC7. */
function unpack(source: CompressedTexture): DataTexture {
  const levels = (source.mipmaps as unknown as Level[]).slice(source.mipmaps!.length > 1 ? 1 : 0)
    .map((l) => ({ data: decodeBc7(l.data, l.width, l.height), width: l.width, height: l.height }));
  const texture = new DataTexture(levels[0].data, levels[0].width, levels[0].height, RGBAFormat, UnsignedByteType);
  texture.mipmaps = levels as never;
  if (source.colorSpace === SRGBColorSpace) texture.colorSpace = SRGBColorSpace;
  source.dispose();
  return texture;
}

/** The GPU has its copy; a hundred megabytes of unused arrays should not stay behind. */
function forgetPixels(texture: Texture): void {
  for (const level of (texture.mipmaps ?? []) as unknown as Level[]) level.data = NOTHING;
  const image = texture.image as { data?: Uint8Array } | null;
  if (image?.data) image.data = NOTHING;
}
const NOTHING = new Uint8Array(0);
