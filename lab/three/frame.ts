/** Frame data shared by every material, and the camera with its sub-pixel jitter. */
import { Matrix4, PerspectiveCamera, Vector3, type Node, type WebGPURenderer } from 'three/webgpu';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { block } from './bridge.ts';

/** Scene resolution and resolution of the resolved picture; equal unless the resolver upscales. */
export interface Resolution { width: number; height: number; outWidth: number; outHeight: number }

/** Sample position of frame `i` inside the pixel, centred on 0. Halton (2, 3) covers the pixel evenly at any length. */
export function jitterOf(i: number, phases: number): [number, number] {
  if (phases === 0) return [0, 0];
  const k = (i % phases) + 1;
  return [halton(k, 2) - 0.5, halton(k, 3) - 0.5];
}

function halton(i: number, base: number): number {
  let f = 1, r = 0;
  for (; i > 0; i = Math.floor(i / base)) { f /= base; r += f * (i % base); }
  return r;
}

export class FrameData {
  readonly data: UniformStruct<any>;
  /** Declares the global `F` of type FrameData, read as `F.value[0]`. Put it into `uses` of every shader. */
  readonly uses: Node[];
  readonly camera: PerspectiveCamera;
  readonly sun = new Vector3(-0.62, 0.42, -0.55).normalize();
  time = 0;
  index = 0;
  /** Offset of this frame's samples from the pixel centres, in pixels of the scene target. */
  jitter: [number, number] = [0, 0];
  private readonly stable = new Matrix4();
  private readonly previous = new Matrix4();
  private readonly jittered = new Matrix4();

  constructor(device: GPUDevice, renderer: WebGPURenderer) {
    this.data = new UniformStruct(device, 'FrameData', {
      viewProj: 'mat4x4f', stableViewProj: 'mat4x4f', previousViewProj: 'mat4x4f', invViewProj: 'mat4x4f',
      shadow0: 'mat4x4f', shadow1: 'mat4x4f',
      eye: 'vec3f', time: 'f32', sun: 'vec3f', dt: 'f32', forward: 'vec3f', index: 'u32',
      size: 'vec2f', invSize: 'vec2f', outSize: 'vec2f', jitter: 'vec2f', linearDepth: 'vec2f',
    });
    this.uses = block('F', this.data);
    this.camera = new PerspectiveCamera(50, 1, 0.05, 4000);
    // render() sets these two on first use and then recomputes the projection once. Doing it here makes the
    // first frame correct and lets this class own the projection matrix from the start.
    this.camera.coordinateSystem = renderer.coordinateSystem;
    (this.camera as unknown as { _reversedDepth: boolean })._reversedDepth = renderer.reversedDepthBuffer;
  }

  /** Call once per frame after moving the camera. `jitter` in pixels of the scene target. */
  begin(dt: number, { width, height, outWidth, outHeight }: Resolution, jitter: [number, number]): void {
    const { camera } = this;
    this.jitter = jitter;
    camera.aspect = outWidth / outHeight;
    camera.clearViewOffset(); // also updates the projection matrix
    camera.updateMatrixWorld();
    this.stable.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (this.index === 0) this.previous.copy(this.stable);

    // A positive offset moves the sampling point right and down. In output pixels, because setViewOffset() also sets
    // aspect = fullWidth / fullHeight: the rounded size of a scaled scene would stretch the picture by up to a pixel.
    camera.setViewOffset(outWidth, outHeight, (jitter[0] * outWidth) / width, (jitter[1] * outHeight) / height, outWidth, outHeight);
    this.jittered.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const p = camera.projectionMatrix.elements;
    this.data.set({
      viewProj: this.jittered, stableViewProj: this.stable, previousViewProj: this.previous, invViewProj: this.jittered.clone().invert(),
      eye: camera.position, time: this.time, sun: this.sun, dt, forward: camera.getWorldDirection(new Vector3()), index: this.index,
      size: [width, height], invSize: [1 / width, 1 / height], outSize: [outWidth, outHeight], jitter,
      linearDepth: [p[14], p[10]], // distance along the view axis = x / (depth + y), reversed depth
    });
  }

  end(): void {
    this.previous.copy(this.stable);
    this.index++;
  }
}
