/** Render targets of the frame graph. With reversedDepthBuffer every DepthTexture must use FloatType (depth32float). */
import { DepthTexture, FloatType, HalfFloatType, LinearFilter, NearestFilter, RedFormat, RenderTarget, RGBAFormat, RGFormat } from 'three/webgpu';

/** Colour rgba16float, motion rg16float (NDC now minus NDC before) and depth32float that later passes can sample. */
export function sceneTarget(width = 4, height = 4): RenderTarget {
  const rt = new RenderTarget(width, height, {
    count: 2, type: HalfFloatType, format: RGBAFormat, minFilter: NearestFilter, magFilter: NearestFilter,
    depthTexture: new DepthTexture(width, height, FloatType),
  });
  rt.textures[0].name = 'scene.colour';
  rt.textures[1].name = 'scene.motion';
  rt.textures[1].format = RGFormat;
  return rt;
}

/** Copy of the opaque picture for refraction: colour rgba16float and distance along the view axis r32float. */
export function snapshotTarget(width = 4, height = 4): RenderTarget {
  const rt = new RenderTarget(width, height, { count: 2, type: HalfFloatType, format: RGBAFormat, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter });
  rt.textures[0].name = 'snapshot.colour';
  rt.textures[1].name = 'snapshot.distance';
  rt.textures[1].type = FloatType;
  rt.textures[1].format = RedFormat;
  return rt;
}

export function colourTarget(name: string, width = 4, height = 4): RenderTarget {
  const rt = new RenderTarget(width, height, { type: HalfFloatType, format: RGBAFormat, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter });
  rt.texture.name = name;
  return rt;
}
