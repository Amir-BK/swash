/**
 * Measures a temporal resolver against the truth: the same moment supersampled with 256 jittered frames.
 *   node tools/shot.mjs --url "lab/three/?aa=taa&still" --eval "await lab.evaluate()"
 */
import { CustomBlending, FloatType, NearestFilter, NodeMaterial, OneFactor, QuadMesh, RenderTarget, RGBAFormat, type WebGPURenderer } from 'three/webgpu';
import { fragCoord, named, shader } from './bridge.ts';
import { jitterOf, type FrameData, type Resolution } from './frame.ts';
import type { Resolver } from './taa.ts';

const SAMPLES = 256;

interface Parts {
  renderer: WebGPURenderer;
  frame: FrameData;
  view: RenderTarget;
  resolver: Resolver;
  size: Resolution;
  step: (n: number, dt?: number, each?: (i: number) => void) => Promise<void>;
  renderScene: (dt: number, jitter: [number, number]) => void;
  /** Changes the scene resolution and returns the former scale. */
  setScale: (scale: number) => number;
}

export interface Report {
  /** Peak signal to noise ratio in dB after tone mapping, against the supersampled picture. */
  still: number;
  slow: number;
  fast: number;
  /** Gradient energy relative to the truth: 1 = equally sharp, less = blurred, more = aliased or noisy. */
  sharpness: { still: number; slow: number; fast: number };
  /** Mean change of a resting picture from one frame to the next, in 8 bit steps. */
  flicker: number;
}

export function createEvaluation({ renderer, frame, view, resolver, size, step, renderScene, setScale }: Parts): (options?: { show?: 'still' | 'slow' | 'fast' }) => Promise<Report> {
  const sum = new RenderTarget(4, 4, { type: FloatType, format: RGBAFormat, depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter });
  const add = new NodeMaterial();
  add.name = 'reference';
  add.fragmentNode = shader(`fn lab_add(px: vec4f) -> vec4f { return vec4f(textureLoad(sceneColour, vec2i(px.xy), 0).rgb, 1.0) / ${SAMPLES}.0; }`, [named('sceneColour', view.textures[0])])({ px: fragCoord });
  add.depthTest = add.depthWrite = false;
  add.blending = CustomBlending;
  add.blendSrc = add.blendDst = OneFactor;
  const quad = new QuadMesh(add);

  /** Adds up jittered frames of the current moment at output resolution, box filtered. */
  const truth = async (): Promise<Float32Array> => {
    const scale = setScale(1);
    sum.setSize(size.outWidth, size.outHeight);
    renderer.setRenderTarget(sum);
    renderer.setClearColor(0x000000, 0);
    renderer.clear();
    renderer.setClearColor(0x000000, 1);
    for (let i = 0; i < SAMPLES; i++) {
      renderScene(0, jitterOf(i, SAMPLES));
      renderer.autoClear = false;
      renderer.setRenderTarget(sum);
      quad.render(renderer);
      renderer.autoClear = true;
      if (i % 16 === 15) await new Promise(requestAnimationFrame);
    }
    setScale(scale);
    return display(await renderer.readRenderTargetPixelsAsync(sum, 0, 0, sum.width, sum.height) as Float32Array);
  };
  const picture = async (): Promise<Float32Array> => {
    const t = resolver.latest;
    return display(halfToFloat(await renderer.readRenderTargetPixelsAsync(t, 0, 0, t.width, t.height) as Uint16Array));
  };

  const { position } = frame.camera;
  const home = position.clone();
  const turn = frame.camera.quaternion.clone();
  /** Walks sideways while turning; `speed` 1 moves the picture by roughly one pixel per frame. */
  const travel = (speed: number) => (i: number): void => {
    position.copy(home);
    frame.camera.quaternion.copy(turn);
    frame.camera.rotateY(0.00055 * speed * (i - 60));
    frame.camera.translateX(0.002 * speed * (i - 60));
  };

  return async ({ show } = {}) => {
    const moving = async (speed: number, name: string): Promise<[number, number]> => {
      frame.time = 10; // the same waves for every candidate
      await step(61, 1 / 60, travel(speed));
      const got = await picture();
      const want = await truth();
      if (show === name) showError(got, want, size);
      return [psnr(got, want), energy(got, size) / energy(want, size)];
    };
    const slow = await moving(0.7, 'slow'), fast = await moving(8, 'fast');
    travel(0)(0);
    await step(96, 0);
    const a = await picture();
    await step(1, 0);
    const b = await picture();
    const want = await truth();
    if (show === 'still') showError(a, want, size);
    let change = 0;
    for (let i = 0; i < a.length; i++) change += Math.abs(a[i] - b[i]);
    const r = (v: number, digits = 2): number => Number(v.toFixed(digits));
    return {
      still: r(psnr(a, want)), slow: r(slow[0]), fast: r(fast[0]),
      sharpness: { still: r(energy(a, size) / energy(want, size)), slow: r(slow[1]), fast: r(fast[1]) },
      flicker: r((change / a.length) * 255, 3),
    };
  };
}

/** Luma after the tone curve and transfer function of post.wgsl. */
function display(px: Float32Array): Float32Array {
  const out = new Float32Array(px.length / 4);
  const tone = (v: number): number => {
    const x = Math.max(v, 0) * 0.62;
    const c = Math.min(1, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14));
    return c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
  };
  for (let i = 0, j = 0; i < px.length; i += 4) out[j++] = 0.2126 * tone(px[i]) + 0.7152 * tone(px[i + 1]) + 0.0722 * tone(px[i + 2]);
  return out;
}

/** Covers the page with the signed error: red = too bright, blue = too dark, full colour at 16 of 255 steps. */
function showError(got: Float32Array, want: Float32Array, { outWidth, outHeight }: Resolution): void {
  const canvas = Object.assign(document.createElement('canvas'), { width: outWidth, height: outHeight });
  canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh';
  const pixels = new ImageData(outWidth, outHeight);
  for (let i = 0; i < got.length; i++) {
    const e = (got[i] - want[i]) * 255 * 16;
    pixels.data.set([Math.max(e, 0), 0, Math.max(-e, 0), 255], i * 4);
  }
  canvas.getContext('2d')!.putImageData(pixels, 0, 0);
  document.body.append(canvas);
}

function psnr(a: Float32Array, b: Float32Array): number {
  let e = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; e += d * d; }
  return -10 * Math.log10(e / a.length);
}

function energy(v: Float32Array, { outWidth: w, outHeight: h }: Resolution): number {
  let e = 0;
  for (let y = 0; y < h - 1; y++) for (let x = 0, i = y * w; x < w - 1; x++, i++) e += (v[i + 1] - v[i]) ** 2 + (v[i + w] - v[i]) ** 2;
  return e;
}

const halves = new Float32Array(65536);
for (let h = 0; h < 65536; h++) {
  const e = (h >> 10) & 31, m = h & 1023;
  halves[h] = (h & 32768 ? -1 : 1) * (e === 0 ? m * 2 ** -24 : e === 31 ? (m ? 0 : 65504) : (1 + m / 1024) * 2 ** (e - 15));
}
function halfToFloat(v: Uint16Array): Float32Array {
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = halves[v[i]];
  return out;
}
