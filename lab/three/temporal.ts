/**
 * three's own temporal nodes inside a hand-made frame graph. They are written for RenderPipeline and PassNode:
 * the input size comes from `beautyNode.passNode.renderTarget`, the jitter from callbacks of the pipeline.
 * Here the first is faked and the second stays with FrameData.
 */
import { NodeMaterial, QuadMesh, type Node, type RenderTarget, type Texture, type WebGPURenderer } from 'three/webgpu';
import { texture } from 'three/tsl';
import { taau } from 'three/addons/tsl/display/TAAUNode.js';
import { traa } from 'three/addons/tsl/display/TRAANode.js';
import { named, type Tsl } from './bridge.ts';
import type { FrameData } from './frame.ts';
import type { Resolver } from './taa.ts';
import { colourTarget } from './targets.ts';

export class ThreeTemporal implements Resolver {
  readonly phases = 32;
  readonly output: Node & { value: Texture };
  private readonly node: Tsl;
  private readonly trigger: QuadMesh;
  private readonly pixel = colourTarget('temporal.trigger', 1, 1);
  private ready = false;

  constructor(kind: 'traa' | 'taau', private readonly frame: FrameData, scene: RenderTarget) {
    // Not passTexture(): its clone() drops the offset of a lookup, TRAANode then compares a pixel with itself only
    // and clips the history to the current frame.
    const beauty = Object.assign(texture(scene.textures[0]), { passNode: { renderTarget: scene } });
    this.node = (kind === 'traa' ? traa : taau)(beauty as never, texture(scene.depthTexture!) as never, texture(scene.textures[1]) as never, frame.camera);
    this.output = named('resolved', this.latest.texture);
    const m = new NodeMaterial();
    m.name = `${kind}.trigger`;
    m.fragmentNode = this.node;
    m.depthTest = m.depthWrite = false;
    this.trigger = new QuadMesh(m);
  }

  /** Both nodes size themselves: TRAANode like the scene target, TAAUNode like renderer.getDrawingBufferSize(). */
  setSize(): void {}

  render(renderer: WebGPURenderer): void {
    this.node._jitterOffset?.value.set(...this.frame.jitter); // TAAUNode weights its samples by distance
    if (this.ready) { this.node.updateBefore({ renderer }); return; }
    // The first use inside a material builds the node; that render() also calls updateBefore().
    renderer.setRenderTarget(this.pixel);
    this.trigger.render(renderer);
    this.ready = true;
  }

  get latest(): RenderTarget { return this.node._resolveRenderTarget; }
}
