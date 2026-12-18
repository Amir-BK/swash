/** 7. Two shadow cascades in one depth array: depth-only passes, comparison sampling and raw reads. */
import { BoxGeometry, DepthTexture, FloatType, LinearFilter, Mesh, NodeMaterial, OrthographicCamera, RenderTarget, Scene, WebGPURenderer, type Texture } from 'three/webgpu';
import { float, int, samplerComparison, uniformTexture, vec2, vec4, wgslFn } from 'three/tsl';
import { rawTexture } from '../bridge.ts';
import { shadowTarget } from '../shadows.ts';
import { countGpuCalls, evalFragment, type Probe } from './kit.ts';

export const probes: Probe[] = [
  {
    id: '7.1', title: 'depth-only array target, one render() per layer',
    async run({ device, renderer }, t) {
      const run = async (r: WebGPURenderer, reversed: boolean): Promise<void> => {
        const what = reversed ? 'reversed' : 'standard';
        const rt = shadowTarget(256, 2, reversed);
        const scene = new Scene();
        const caster = new NodeMaterial();
        caster.fragmentNode = vec4(0) as never;
        // A 2 m box on the left half, its top 4 m below the light plane (depth range 10 m).
        const box = new Mesh(new BoxGeometry(2, 2, 2), caster);
        box.position.set(-1, 5, 0);
        scene.add(box);
        const camera = (half: number): OrthographicCamera => {
          const c = new OrthographicCamera(-half, half, half, -half, 0, 10);
          c.position.set(0, 10, 0);
          c.up.set(0, 0, -1);
          c.lookAt(0, 0, 0);
          c.updateMatrixWorld();
          return c;
        };
        const cams = [camera(2), camera(8)];
        const calls = await countGpuCalls(device, () => {
          cams.forEach((c, layer) => { r.setRenderTarget(rt, layer); r.render(scene, c); });
          r.setRenderTarget(null);
        });
        t.note(`${what}: submits for two cascades: ${calls.submit}`);

        const D = uniformTexture(rt.depthTexture!);
        const f = wgslFn(/* wgsl */`
fn probe_csm(d: texture_depth_2d_array, c: sampler_comparison, uv0: vec2f, z: f32, layer: i32) -> vec4f {
  let size = vec2f(textureDimensions(d));
  let raw = textureLoad(d, vec2i(uv0 * size), layer, 0);
  let g = textureGather(d, probeNearest_sampler, uv0, layer); // raw depth of four texels, for PCSS blocker search
  return vec4f(raw, textureSampleCompareLevel(d, c, uv0, layer, z), g.x, size.x);
}`, [nonFilteringSampler() as never]);
        const at = async (uv: [number, number], z: number, layer: number): Promise<number[]> => [...(await evalFragment(r, (f as any)(D, samplerComparison(D), vec2(...uv), float(z), int(layer)))).slice(0, 4)];
        const zTop = reversed ? 0.6 : 0.4, zEmpty = reversed ? 0 : 1;
        const below = reversed ? 0.5 : 0.5, above = reversed ? 0.7 : 0.3;
        // cascade 0 spans x -2..2: the box covers uv.x 0..0.5; cascade 1 spans -8..8: uv.x 0.375..0.5
        t.near(`${what} cascade 0 under the box: raw, lit?, gather, size`, await at([0.25, 0.5], below, 0), [zTop, 0, zTop, 256], 1e-3);
        t.near(`${what} cascade 0 above the box`, (await at([0.25, 0.5], above, 0)).slice(0, 2), [zTop, 1], 1e-3);
        t.near(`${what} cascade 0 right half is empty`, (await at([0.75, 0.5], below, 0)).slice(0, 2), [zEmpty, 1], 1e-3);
        t.near(`${what} cascade 1 at uv 0.25 is empty, at 0.45 the box`, [(await at([0.25, 0.5], below, 1))[0], (await at([0.45, 0.5], below, 1))[0]], [zEmpty, zTop], 1e-3);
      };
      await run(renderer, true);
      const other = new WebGPURenderer({ canvas: document.createElement('canvas'), device, reversedDepthBuffer: false } as never);
      await other.init();
      await run(other, false);
    },
  },
  {
    id: '7.2', title: 'resizing a depth array',
    async run({ renderer }, t) {
      const size = (rt: RenderTarget, t: Texture = rt.depthTexture!): string => { renderer.initRenderTarget(rt); const g = rawTexture(renderer, t); return `${g.width} x ${g.height} x ${g.depthOrArrayLayers}`; };
      const stuck = shadowTarget(16, 2, true);
      t.equal('depth-only target', size(stuck), '16 x 16 x 2');
      stuck.setSize(32, 32, 2);
      t.equal('trap: setSize(32, 32, 2) changes nothing, the size comes from the depth texture', size(stuck), '16 x 16 x 2');
      const shadow = shadowTarget(16, 2, true);
      size(shadow);
      Object.assign(shadow.depthTexture!.image, { width: 32, height: 32 });
      shadow.setSize(32, 32, 2);
      t.equal('size of depthTexture.image first, then setSize(32, 32, 2)', size(shadow), '32 x 32 x 2');

      const colour = new RenderTarget(16, 16, { depth: 2, depthBuffer: false });
      t.equal('colour array target', size(colour, colour.texture), '16 x 16 x 2');
      colour.setSize(32, 32);
      t.equal('trap: setSize(32, 32) drops to one layer', size(colour, colour.texture), '32 x 32 x 1');
    },
  },
];

/**
 * textureGather on depth needs a NON-filtering sampler, and three.js only declares one for a depth texture that has
 * no compareFunction and is not NearestFilter. A 1x1 depth texture donates it. textureLoad needs no sampler at all.
 */
function nonFilteringSampler(): unknown {
  if (!donor) {
    const depth = new DepthTexture(1, 1, FloatType);
    depth.magFilter = depth.minFilter = LinearFilter;
    donor = (uniformTexture(depth) as any).setName('probeNearest');
  }
  return donor;
}
let donor: unknown;
