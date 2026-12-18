/** Hand-written temporal resolve: two history targets that swap roles and one fullscreen pass. Also upscales. */
import { NodeMaterial, QuadMesh, type Node, type RenderTarget, type Texture, type WebGPURenderer } from 'three/webgpu';
import { uniform } from 'three/tsl';
import { fragCoord, named, shader } from './bridge.ts';
import type { FrameData } from './frame.ts';
import { colourTarget } from './targets.ts';
import taaCode from './taa.wgsl?raw';

/** Turns the jittered scene target into the picture that post processing reads. */
export interface Resolver {
  /** Length of the jitter sequence that suits the resolver, 0 = samples stay in the pixel centres. */
  readonly phases: number;
  /** The result as global `resolved`. */
  readonly output: Node & { value: Texture };
  setSize(outWidth: number, outHeight: number): void;
  render(renderer: WebGPURenderer): void;
  /** Target that holds the latest result. */
  readonly latest: RenderTarget;
}

/** No anti-aliasing: the scene target as it is. */
export class Unresolved implements Resolver {
  readonly phases = 0;
  readonly output;
  constructor(readonly latest: RenderTarget) { this.output = named('resolved', latest.textures[0]); }
  setSize(): void {}
  render(): void {}
}

export class Taa implements Resolver {
  phases = 16;
  /** Falloff of the reconstruction filter: higher is sharper, lower is calmer. */
  readonly sharpness = uniform(3.5);
  /** Longest memory in frames, for resting and for moving pixels. */
  readonly memoryStill = uniform(24);
  readonly memoryMoving = uniform(5);
  /** Width of the colour box that history must stay in, in standard deviations, for resting and for moving pixels. */
  readonly boxStill = uniform(1.5);
  readonly boxMoving = uniform(0.9);
  /** How much bright samples are held back: 0 = true mean, 1 = calm glints but darker edges next to bright areas. */
  readonly compression = uniform(0.2);
  /** How fast history that had to be clipped is forgotten, 0..1. */
  readonly doubt = uniform(1);

  private readonly targets = [colourTarget('taa.a'), colourTarget('taa.b')];
  private readonly history = named('taaHistory', this.targets[1].texture);
  readonly output = named('resolved', this.targets[0].texture);
  private readonly quad: QuadMesh;
  private side = 0;

  constructor(frame: FrameData, scene: RenderTarget) {
    const resolve = shader(taaCode, [frame.uses, this.history, named('sceneColour', scene.textures[0]), named('sceneMotion', scene.textures[1]), named('sceneDepth', scene.depthTexture!)]);
    const m = new NodeMaterial();
    m.name = 'taa';
    m.fragmentNode = resolve({
      px: fragCoord, sharpness: this.sharpness, memoryStill: this.memoryStill, memoryMoving: this.memoryMoving, boxStill: this.boxStill, boxMoving: this.boxMoving, compression: this.compression, doubt: this.doubt,
    });
    m.depthTest = m.depthWrite = false;
    this.quad = new QuadMesh(m);
  }

  setSize(outWidth: number, outHeight: number): void { for (const t of this.targets) t.setSize(outWidth, outHeight); }

  render(renderer: WebGPURenderer): void {
    const now = this.targets[this.side], before = this.targets[1 - this.side];
    this.history.value = before.texture;
    renderer.setRenderTarget(now);
    this.quad.render(renderer);
    this.output.value = now.texture;
    this.side = 1 - this.side;
  }

  get latest(): RenderTarget { return this.targets[1 - this.side]; }
}
