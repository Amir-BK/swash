/** Uniforms shared by all underwater passes, and the WGSL that reads them. */
import { UniformStruct } from '../../gpu/struct.ts';

/** Nodes of the grid that holds the height of the near plane above the water. */
export const LINE_GRID: [number, number] = [64, 36];
/** Resolution of the light map the shafts are marched through. */
export const LIGHT_SIZE = 1024;
/** Bytes of the state buffer, see under_State. */
export const STATE_BYTES = 48;

export function createFrame(device: GPUDevice) {
  return new UniformStruct(device, 'UnderFrame', {
    viewProj: 'mat4x4f',
    /** xyz eye, w near plane distance. */
    eye: 'vec4f',
    /** World ray through uv (0, 0), per uv.x and per uv.y, for a view depth of one metre. w: far plane, aspect, time. */
    rayCorner: 'vec4f', rayRight: 'vec4f', rayDown: 'vec4f',
    forward: 'vec4f',
    sun: 'vec4f', sunlight: 'vec4f', skylight: 'vec4f',
    absorb: 'vec4f', scatter: 'vec4f', bed: 'vec4f',
    /** Caustic map: centre xy, shear zw. */
    caustic: 'vec4f',
    size: 'vec2f', outSize: 'vec2f',
    /** Texel of depthScene at pixel (0, 0) of the picture. */
    sceneOffset: 'vec2f',
    /** Offset of the samples from the pixel centres, in pixels. */
    jitter: 'vec2f',
    causticExtent: 'f32', causticGain: 'f32',
    shafts: 'f32', murk: 'f32', seaLevel: 'f32', dt: 'f32',
    index: 'u32', lineWidth: 'f32', focus: 'f32', aperture: 'f32',
  });
}

export type UnderFrame = ReturnType<typeof createFrame>;
