/** Last pass: three's BloomNode as input of our own WGSL, written to the canvas without any extra pass of three.js. */
import { LinearSRGBColorSpace, NodeMaterial, NoToneMapping, QuadMesh, type Node, type RenderTarget, type Texture, type WebGPURenderer } from 'three/webgpu';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { fragCoord, shader, type Tsl } from './bridge.ts';
import postCode from './post.wgsl?raw';

export class Post {
  private readonly quad: QuadMesh;

  constructor(renderer: WebGPURenderer, resolved: Node & { value: Texture }) {
    // Our shader encodes sRGB itself. With any other output colour space three.js would render into an internal
    // rgba16float framebuffer first and add a conversion pass.
    renderer.outputColorSpace = LinearSRGBColorSpace;
    renderer.toneMapping = NoToneMapping;
    const glow = bloom(resolved as never, 0.10, 0.6, 1.6) as Tsl;
    const final = shader(postCode, [resolved]);
    const m = new NodeMaterial();
    m.name = 'post';
    m.fragmentNode = final({ px: fragCoord, bloom: glow.rgb });
    m.depthTest = m.depthWrite = false;
    this.quad = new QuadMesh(m);
  }

  render(renderer: WebGPURenderer, target: RenderTarget | null = null): void {
    renderer.setRenderTarget(target);
    this.quad.render(renderer);
  }
}
