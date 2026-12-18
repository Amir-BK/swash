/** Two orthographic cascades in one depth32float array, drawn by three.js with one render() per layer. */
import { DepthTexture, FloatType, GreaterEqualCompare, LessEqualCompare, LinearFilter, Matrix4, NodeMaterial, OrthographicCamera, RenderTarget, Vector3, type Scene, type Texture, type WebGPURenderer } from 'three/webgpu';
import { vec4 } from 'three/tsl';
import { LAYER } from './bodies.ts';
import type { FrameData } from './frame.ts';

/** Width of each cascade in metres and depth range of both; lab_shadow in shading.wgsl uses the same numbers. */
const WIDTHS = [14, 80];
const RANGE = 120;

/** A depth-only array target. `count: 0` means no colour attachment at all. */
export function shadowTarget(size: number, layers: number, reversed: boolean): RenderTarget {
  const depth = new DepthTexture(size, size, FloatType, undefined, undefined, undefined, LinearFilter, LinearFilter, undefined, undefined, layers);
  depth.name = 'sunShadow';
  depth.compareFunction = reversed ? GreaterEqualCompare : LessEqualCompare; // gives the texture a comparison sampler
  return new RenderTarget(size, size, { count: 0, depth: layers, depthTexture: depth });
}

export class Shadows {
  readonly target: RenderTarget;
  readonly matrices = [new Matrix4(), new Matrix4()];
  private readonly cameras: OrthographicCamera[];
  private readonly material = new NodeMaterial();

  constructor(renderer: WebGPURenderer, readonly size = 4096) {
    this.target = shadowTarget(size, WIDTHS.length, renderer.reversedDepthBuffer);
    this.material.name = 'caster';
    this.material.fragmentNode = vec4(0) as never; // three.js has no pipelines without a fragment stage
    this.cameras = WIDTHS.map((w) => {
      const c = new OrthographicCamera(-w / 2, w / 2, w / 2, -w / 2, 0, RANGE);
      c.coordinateSystem = renderer.coordinateSystem;
      (c as unknown as { _reversedDepth: boolean })._reversedDepth = renderer.reversedDepthBuffer;
      c.updateProjectionMatrix();
      c.layers.set(LAYER.shadow);
      return c;
    });
  }

  get texture(): Texture { return this.target.depthTexture!; }

  /** Places both cascades ahead of the camera, snapped to whole texels so that edges do not crawl. */
  update(frame: FrameData): void {
    const { camera, sun } = frame;
    const ahead = camera.getWorldDirection(new Vector3()).setY(0).normalize();
    this.cameras.forEach((c, i) => {
      const w = WIDTHS[i], texel = w / this.size;
      const focus = camera.position.clone().setY(0).addScaledVector(ahead, w * 0.36);
      c.quaternion.setFromRotationMatrix(new Matrix4().lookAt(sun, new Vector3(), new Vector3(0, 1, 0)));
      const toLight = c.quaternion.clone().invert();
      focus.applyQuaternion(toLight);
      focus.x = Math.round(focus.x / texel) * texel;
      focus.y = Math.round(focus.y / texel) * texel;
      focus.applyQuaternion(c.quaternion);
      c.position.copy(focus).addScaledVector(sun, RANGE / 2);
      c.updateMatrixWorld(true);
      this.matrices[i].multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse);
    });
    frame.data.set({ shadow0: this.matrices[0], shadow1: this.matrices[1] });
  }

  render(renderer: WebGPURenderer, scene: Scene): void {
    scene.overrideMaterial = this.material; // bodies; the sand caster opts out with allowOverride = false
    this.cameras.forEach((c, layer) => {
      renderer.setRenderTarget(this.target, layer);
      renderer.render(scene, c);
    });
    scene.overrideMaterial = null;
  }
}
