/** KTX2 files with BC7 blocks and zstd supercompression. three's KTX2Loader uploads them without a transcoder. */
import { constants as z, zstdCompressSync } from 'node:zlib';
import { KHR_DF_MODEL_RGBSDA, KHR_SUPERCOMPRESSION_ZSTD, VK_FORMAT_BC7_SRGB_BLOCK, VK_FORMAT_BC7_UNORM_BLOCK, VK_FORMAT_R8G8B8A8_UNORM, write } from 'ktx-parse';
import { Bc7Encoder, decodeImage } from './bc7.mjs';

const KHR_DF_MODEL_BC7 = 134;

const compress = (bytes) => zstdCompressSync(bytes, {
  params: { [z.ZSTD_c_compressionLevel]: 22, [z.ZSTD_c_windowLog]: 24, [z.ZSTD_c_contentSizeFlag]: 1 },
});

function container(levels, packed, vkFormat, descriptor) {
  return write({
    vkFormat,
    typeSize: 1,
    pixelWidth: levels[0].size,
    pixelHeight: levels[0].size,
    pixelDepth: 0,
    layerCount: 0,
    faceCount: 1,
    levelCount: levels.length,
    supercompressionScheme: KHR_SUPERCOMPRESSION_ZSTD,
    levels: packed,
    dataFormatDescriptor: [{ vendorId: 0, descriptorType: 0, versionNumber: 2, colorPrimaries: 1, flags: 0, ...descriptor }],
    keyValue: { KTXwriter: 'swash asset pipeline' },
    globalData: null,
  }, { keepWriter: true });
}

const sumBytes = (packed) => packed.reduce((s, l) => s + l.uncompressedByteLength, 0);

/**
 * @param {{ data: Float32Array, size: number }[]} levels RGBA 0..255, largest first
 * @param {{ srgb: boolean, weights: number[], lambda: number }} options see Bc7Encoder
 * @returns file bytes, error of the top level per channel (8 bit steps, root mean square) and the decoded top level
 */
export function encodeKtx2(levels, { srgb, weights, lambda }) {
  let top = null;
  const packed = levels.map(({ data, size }, level) => {
    // Small levels weigh nothing, they get a better quality.
    const blocks = new Bc7Encoder({ weights, lambda: level < 3 ? lambda : lambda * 0.4 }).encode(data, size, size);
    if (level === 0) top = decodeImage(blocks, size, size);
    return { levelData: new Uint8Array(compress(blocks)), uncompressedByteLength: blocks.length };
  });
  const bytes = container(levels, packed, srgb ? VK_FORMAT_BC7_SRGB_BLOCK : VK_FORMAT_BC7_UNORM_BLOCK, {
    colorModel: KHR_DF_MODEL_BC7,
    transferFunction: srgb ? 2 : 1,
    texelBlockDimension: [3, 3, 0, 0],
    bytesPlane: [16, 0, 0, 0, 0, 0, 0, 0],
    samples: [{ bitOffset: 0, bitLength: 127, channelType: 0, samplePosition: [0, 0, 0, 0], sampleLower: 0, sampleUpper: 0xffffffff }],
  });
  const { data } = levels[0];
  const error = [0, 0, 0, 0];
  for (let i = 0; i < data.length; i++) error[i & 3] += (top[i] - data[i]) ** 2;
  return { bytes, top, rmse: error.map((e) => Math.sqrt((e * 4) / data.length)), memory: sumBytes(packed) };
}

/** Plain RGBA8 for noise that block compression would smear. `step` rounds the values so that zstd has something to do. */
export function encodeRgba8(levels, step = 4) {
  const packed = levels.map(({ data }) => {
    const b = Uint8Array.from(data, (v) => Math.min(255, Math.round(v / step) * step));
    return { levelData: new Uint8Array(compress(b)), uncompressedByteLength: b.length };
  });
  const bytes = container(levels, packed, VK_FORMAT_R8G8B8A8_UNORM, {
    colorModel: KHR_DF_MODEL_RGBSDA,
    transferFunction: 1,
    texelBlockDimension: [0, 0, 0, 0],
    bytesPlane: [4, 0, 0, 0, 0, 0, 0, 0],
    samples: [0, 1, 2, 15].map((channelType, i) => ({ bitOffset: i * 8, bitLength: 7, channelType, samplePosition: [0, 0, 0, 0], sampleLower: 0, sampleUpper: 255 })),
  });
  return { bytes, memory: sumBytes(packed) };
}
