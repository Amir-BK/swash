/** 9. Output to the canvas, RenderPipeline, bloom and manual fullscreen passes. */
import { HalfFloatType, LinearSRGBColorSpace, NodeMaterial, NoToneMapping, QuadMesh, RenderPipeline, RenderTarget, RGBAFormat, WebGPURenderer } from 'three/webgpu';
import { screenUV, texture, vec3, vec4, wgslFn } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { countGpuCalls, floatTarget, readTarget, type Check, type Ctx, type Probe } from './kit.ts';

/** Reads the first pixel of a canvas through a 2D canvas, i.e. what the user sees. */
async function pixelOf(canvas: HTMLCanvasElement): Promise<number[]> {
  const c = new OffscreenCanvas(4, 4).getContext('2d')!;
  c.drawImage(await createImageBitmap(canvas), 0, 0);
  return [...c.getImageData(1, 1, 1, 1).data].slice(0, 3);
}

export const probes: Probe[] = [
  {
    id: '9.1', title: 'linear 0.2140 must arrive as sRGB 127 or 128 on the canvas, three ways',
    async run({ device }: Ctx, t: Check) {
      const make = async (): Promise<[WebGPURenderer, HTMLCanvasElement]> => {
        const canvas = document.createElement('canvas');
        const r = new WebGPURenderer({ canvas, device, reversedDepthBuffer: true, alpha: false } as never);
        await r.init();
        r.setPixelRatio(1);
        r.setSize(64, 64, false);
        return [r, canvas];
      };
      const grey = 0.21404;

      // a) three converts: render into an internal rgba16float framebuffer, then an extra output quad.
      const [a, ca] = await make();
      const m = new NodeMaterial();
      m.fragmentNode = vec4(grey, grey, grey, 1) as never;
      const qa = new QuadMesh(m);
      qa.render(a);
      t.near('default outputColorSpace (SRGB)', await pixelOf(ca), [127, 127, 127], 1.01);
      const na = await countGpuCalls(device, () => qa.render(a));
      t.note(`default path: ${na.submit} submits for one quad`);

      // b) the last pass encodes by itself: one pass straight into the canvas.
      const [b, cb] = await make();
      b.outputColorSpace = LinearSRGBColorSpace;
      b.toneMapping = NoToneMapping;
      const encode = wgslFn(/* wgsl */`
fn probe_oetf(c: vec3f) -> vec4f {
  return vec4f(select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308)), 1.0);
}`);
      const mb = new NodeMaterial();
      mb.fragmentNode = (encode as any)(vec3(grey));
      const qb = new QuadMesh(mb);
      qb.render(b);
      t.near('own OETF, outputColorSpace = LinearSRGBColorSpace', await pixelOf(cb), [127, 127, 127], 1.01);
      const nb = await countGpuCalls(device, () => qb.render(b));
      t.equal('own OETF path: submits', nb.submit, 1);

      // c) RenderPipeline adds renderOutput() itself.
      const [c, cc] = await make();
      const rp = new RenderPipeline(c, vec4(grey, grey, grey, 1) as never);
      rp.render();
      t.near('RenderPipeline', await pixelOf(cc), [127, 127, 127], 1.01);
      const nc = await countGpuCalls(device, () => rp.render());
      t.equal('RenderPipeline path: submits', nc.submit, 1);
    },
  },
  {
    id: '9.2', title: 'BloomNode on a texture of a hand-made frame graph',
    async run({ device, renderer }: Ctx, t: Check) {
      const src = new RenderTarget(256, 256, { type: HalfFloatType, format: RGBAFormat, depthBuffer: false });
      const dot = new NodeMaterial();
      const f = wgslFn(`fn probe_dot(p: vec2f) -> vec4f { return vec4f(vec3f(select(0.0, 50.0, length(p - 0.5) < 0.02)), 1.0); }`);
      dot.fragmentNode = (f as any)(screenUV);
      const q = new QuadMesh(dot);
      const dst = floatTarget(256, 256);
      const b = bloom(texture(src.texture) as never, 1, 0.5, 1);
      const m = new NodeMaterial();
      m.fragmentNode = texture(src.texture).add(b as never) as never;
      const out = new QuadMesh(m);
      const frame = (): void => {
        renderer.setRenderTarget(src); q.render(renderer);
        renderer.setRenderTarget(dst); out.render(renderer);
        renderer.setRenderTarget(null);
      };
      frame();
      await new Promise(requestAnimationFrame);
      const n = await countGpuCalls(device, frame);
      const px = await readTarget(renderer, dst);
      t.isTrue('energy spreads 30 px away from the dot', px[(128 * 256 + 158) * 4] > 0.01, String(px[(128 * 256 + 158) * 4]));
      t.note(`bloom frame: ${n.submit} submits (high pass, 5 x 2 blurs, composite, plus the two passes of the test)`);
      await new Promise(requestAnimationFrame);
      const twice = await countGpuCalls(device, () => { frame(); frame(); });
      t.equal('two frames inside one animation frame: the bloom (updateBeforeType FRAME) runs only once', twice.submit, n.submit + 2);
      await new Promise(requestAnimationFrame);
      const forced = await countGpuCalls(device, () => { frame(); (renderer as any)._nodes.nodeFrame.update(); frame(); });
      t.equal('with renderer._nodes.nodeFrame.update() between them it runs twice', forced.submit, 2 * n.submit);
    },
  },
  {
    id: '9.3', title: 'effect nodes take their size from the drawing buffer, also with a 1 x 1 OffscreenCanvas',
    async run({ device }: Ctx, t: Check) {
      const r = new WebGPURenderer({ device, canvas: new OffscreenCanvas(1, 1), reversedDepthBuffer: true, alpha: false } as never);
      await r.init();
      const src = new RenderTarget(256, 128, { type: HalfFloatType, format: RGBAFormat, depthBuffer: false });
      const dst = floatTarget(256, 128);
      const width = async (): Promise<number> => {
        const b = bloom(texture(src.texture) as never, 1, 0.5, 1) as any;
        const m = new NodeMaterial();
        m.fragmentNode = b;
        await new Promise(requestAnimationFrame);
        r.setRenderTarget(dst);
        new QuadMesh(m).render(r);
        r.setRenderTarget(null);
        return b._renderTargetBright.width;
      };
      t.near('bloom of a 256 wide picture works at width', await width(), 0);
      r.setSize(256, 128, false);
      t.equal('after renderer.setSize(256, 128, false)', await width(), 128);
      t.equal('setSize() also resized the canvas', `${r.domElement.width} x ${r.domElement.height}`, '256 x 128');
    },
  },
];
