/** 4. Opaque MRT target with sampleable depth, then a second pass that reads it and draws on top of it. */
import {
  BlendMode, BoxGeometry, FloatType, HalfFloatType, MaterialBlending, Mesh, NearestFilter, NodeMaterial, PerspectiveCamera, PlaneGeometry, QuadMesh,
  RenderTarget, RGBAFormat, RedFormat, Scene, UnsignedByteType, type Node, type WebGPURenderer,
} from 'three/webgpu';
import { float, ivec2, mrt, outputStruct, screenCoordinate, textureLoad, uniformTexture, uv, vec2, vec4, wgslFn } from 'three/tsl';
import { fragCoord } from '../bridge.ts';
import { sceneTarget } from '../targets.ts';
import { expectGpuError, GpuSpan, readTarget, type Probe } from './kit.ts';

export const probes: Probe[] = [
  {
    id: '4.1', title: 'MRT with a fragmentNode, sampleable reversed depth, second pass on top of the first',
    async run({ renderer }, t) {
      const W = 64, H = 64;
      const camera = new PerspectiveCamera(90, 1, 0.1, 100);
      const scene = new Scene();
      // A wall at z = -5, left half only.
      const wall = new NodeMaterial();
      wall.fragmentNode = outputStruct(vec4(2, 3, 4, 1), vec2(0.25, -0.5)) as never;
      const a = new Mesh(new PlaneGeometry(10, 20), wall);
      a.position.set(-5, 0, -5);
      scene.add(a);
      const opaque = sceneTarget(W, H);
      renderer.setClearColor(0x000000, 0);
      renderer.setRenderTarget(opaque);
      renderer.render(scene, camera);
      const colour = await readTarget(renderer, opaque, 0) as unknown as Uint16Array;
      const motion = await readTarget(renderer, opaque, 1) as unknown as Uint16Array;
      t.note(`readRenderTargetPixelsAsync returns ${colour.constructor.name} (half floats), colour texel ${[...colour.slice(0, 4)].map((v) => v.toString(16))}, motion stride ${motion.length / W / H} values`);

      // Second target, seeded with a copy of colour and depth.
      const water = sceneTarget(W, H);
      // The first render() into a target with autoClear off clears its depth once. Clear by hand first,
      // otherwise the copied depth is lost in the first frame (and after every resize).
      renderer.setRenderTarget(water);
      renderer.clear();
      renderer.copyTextureToTexture(opaque.textures[0], water.textures[0]);
      renderer.copyTextureToTexture(opaque.textures[1], water.textures[1]);
      renderer.copyTextureToTexture(opaque.depthTexture!, water.depthTexture!);

      const C = uniformTexture(opaque.textures[0]);
      const D = uniformTexture(opaque.depthTexture!);
      const m = new NodeMaterial();
      const f = wgslFn(/* wgsl */`
fn probe_water(c: texture_2d<f32>, d: texture_depth_2d, px: vec4f) -> vec4f {
  let p = vec2i(px.xy);
  return vec4f(textureLoad(c, p, 0).x + 100.0, textureLoad(d, p, 0), px.z, 1.0);
}`);
      m.fragmentNode = outputStruct((f as any)(C, D, fragCoord), vec2(1, 1)) as never;
      const ws = new Scene();
      // Water plane at z = -8, bottom half: hidden behind the wall on the left.
      const b = new Mesh(new PlaneGeometry(40, 8), m);
      b.position.set(0, -4, -8);
      ws.add(b);
      renderer.setRenderTarget(water);
      renderer.autoClear = false;
      renderer.render(ws, camera);
      renderer.autoClear = true;
      renderer.setRenderTarget(null);

      const out = floatCopy(renderer, water.textures[0]);
      const px = await out();
      const at = (x: number, y: number): number[] => [...px.slice((y * W + x) * 4, (y * W + x) * 4 + 4)];
      t.near('upper left: the wall survives the copy', at(8, 8), [2, 3, 4, 1]);
      t.near('lower left: water is hidden by the copied depth', at(8, 56), [2, 3, 4, 1]);
      t.near('lower right: water reads the opaque colour (0) and the cleared reversed depth (0)', at(50, 56).slice(0, 2), [100, 0]);
      t.near('upper right: untouched clear colour', at(50, 8), [0, 0, 0, 0]);
    },
  },
  {
    id: '4.2', title: 'cost of seeding the second target at 2560x1440',
    async run({ device, renderer }, t) {
      const W = 2560, H = 1440;
      const opaque = sceneTarget(W, H), water = sceneTarget(W, H);
      renderer.initRenderTarget(opaque);
      renderer.initRenderTarget(water);
      const camera = new PerspectiveCamera(50, W / H, 0.1, 1000);
      const scene = new Scene();
      const m = new NodeMaterial();
      m.fragmentNode = outputStruct(vec4(uv(), 0.5, 1), vec2(0)) as never;
      for (let i = 0; i < 400; i++) {
        const b = new Mesh(new BoxGeometry(1, 1, 1), m);
        b.position.set(Math.sin(i * 12.9) * 12, Math.cos(i * 78.2) * 7, -8 - (i % 40));
        b.rotation.set(i, i * 2, 0);
        scene.add(b);
      }
      renderer.setRenderTarget(opaque);
      renderer.render(scene, camera);
      const span = new GpuSpan(device);
      const gpu = (x: any): GPUTexture => (renderer as any).backend.get(x).texture;
      const p = ivec2(screenCoordinate);
      const overlay = (q: NodeMaterial): QuadMesh => { q.depthTest = false; q.depthWrite = false; return new QuadMesh(q); };
      const into = (rt: RenderTarget, q: { render(r: any): void }) => (): void => { renderer.setRenderTarget(rt); renderer.autoClear = false; q.render(renderer); renderer.autoClear = true; };

      const all = new NodeMaterial();
      all.fragmentNode = outputStruct(textureLoad(opaque.textures[0], p), (textureLoad(opaque.textures[1], p) as any).xy) as never;
      all.depthNode = textureLoad(opaque.depthTexture!, p) as never;
      const allQuad = overlay(all);
      all.depthWrite = true;

      // Snapshot: colour and linear view distance side by side, both filterable, no depth attachment needed.
      const snap = new RenderTarget(W, H, { type: HalfFloatType, format: RGBAFormat, depthBuffer: false, count: 2 });
      snap.textures[1].type = FloatType;
      snap.textures[1].format = RedFormat;
      const sm = new NodeMaterial();
      sm.fragmentNode = outputStruct(textureLoad(opaque.textures[0], p), vec4(float(0.1).div((textureLoad(opaque.depthTexture!, p) as any).max(1e-7)), 0, 0, 1)) as never;
      const snapQuad = overlay(sm);
      const empty = { render: (r: any) => r.render(new Scene(), camera) };
      for (const q of [allQuad, snapQuad]) into(q === snapQuad ? snap : water, q)();

      const cost = await span.compare({
        'empty render() (three attachments, load/store)': into(water, empty),
        'renderer.copyTextureToTexture colour': () => renderer.copyTextureToTexture(opaque.textures[0], water.textures[0]),
        'renderer.copyTextureToTexture depth': () => renderer.copyTextureToTexture(opaque.depthTexture!, water.depthTexture!),
        'raw encoder: colour + depth': () => {
          const e = device.createCommandEncoder();
          e.copyTextureToTexture({ texture: gpu(opaque.textures[0]) }, { texture: gpu(water.textures[0]) }, [W, H]);
          e.copyTextureToTexture({ texture: gpu(opaque.depthTexture) }, { texture: gpu(water.depthTexture) }, [W, H]);
          device.queue.submit([e.finish()]);
        },
        'quad: colour + motion + frag_depth': into(water, allQuad),
        'quad: colour + r32float distance': into(snap, snapQuad),
      });
      for (const [name, ms] of Object.entries(cost)) t.note(`${name.padEnd(48)} ${ms.toFixed(4)} ms`);
      t.note(`ballast ${span.ballastMs.toFixed(1)} ms`);

      // Does the way depth was seeded change early-z of the pass that follows?
      const heavy = wgslFn(/* wgsl */`
fn probe_heavy(p: vec2f) -> vec4f { var v = vec2f(p * 0.01); for (var i = 0; i < 900; i++) { v = sin(v.yx * 1.7 + vec2f(0.3, 0.7)); } return vec4f(v, 0.5, 1.0); }`);
      const hm = new NodeMaterial();
      hm.fragmentNode = outputStruct((heavy as any)(screenCoordinate), vec2(0)) as never;
      hm.depthWrite = false;
      const layer = (z: number, mat: NodeMaterial): Scene => {
        const s = new Scene();
        const mesh = new Mesh(new PlaneGeometry(400, 400), mat);
        mesh.position.z = z;
        s.add(mesh);
        return s;
      };
      const far = layer(-60, hm), near = layer(-5, m);
      const drawFar = into(water, { render: (r) => r.render(far, camera) });
      const measure = async (what: string): Promise<void> => t.note(`${what.padEnd(48)} ${(await span.compare({ x: drawFar }, 30, 5)).x.toFixed(4)} ms`);
      renderer.setRenderTarget(water); renderer.clear();
      await measure('heavy full-screen layer, visible');
      renderer.setRenderTarget(opaque); renderer.render(near, camera);
      renderer.copyTextureToTexture(opaque.depthTexture!, water.depthTexture!);
      await measure('hidden behind depth from copyTextureToTexture');
      renderer.setRenderTarget(water); renderer.clear(); into(water, allQuad)();
      await measure('hidden behind depth from a frag_depth quad');
      renderer.setRenderTarget(water); renderer.render(near, camera);
      await measure('hidden behind rasterised depth');
      snap.dispose();
      renderer.setRenderTarget(null);
      opaque.dispose();
      water.dispose();
    },
  },
  {
    id: '4.3', title: 'one material in two targets: only the format of attachment 0 is part of the pipeline key',
    async run({ device, renderer }, t) {
      const plane = new PlaneGeometry(10, 10);
      const material = (): NodeMaterial => { const m = new NodeMaterial(); m.fragmentNode = outputStruct(vec4(1), vec4(2)) as never; return m; };
      const target = (count: number, second?: (t: RenderTarget['texture']) => void): RenderTarget => {
        const rt = new RenderTarget(4, 4, { type: HalfFloatType, format: RGBAFormat, count });
        if (second) second(rt.textures[1]);
        return rt;
      };
      const scene = new Scene();
      const camera = new PerspectiveCamera(90, 1, 0.1, 100);
      const mesh = new Mesh(plane, material());
      mesh.position.z = -1;
      scene.add(mesh);
      const draw = (rt: RenderTarget) => async (): Promise<void> => { renderer.setRenderTarget(rt); renderer.render(scene, camera); renderer.setRenderTarget(null); };
      const two = target(2), oneOnly = target(1), eightBit = target(2, (x) => { x.type = UnsignedByteType; });
      t.equal('first target (rgba16float, rgba16float)', await expectGpuError(device, draw(two)), '');
      const fewer = await expectGpuError(device, draw(oneOnly));
      t.isTrue('then a target with one attachment', /ttachment state/.test(fewer), fewer.split('\n')[0].slice(0, 150));
      const other = await expectGpuError(device, draw(eightBit));
      t.isTrue('then a target with another second format', /ttachment state/.test(other), other.split('\n')[0].slice(0, 150));
      mesh.material = material();
      const same = await expectGpuError(device, draw(eightBit));
      t.isTrue('a second material with the same code shares the pipeline and fails as well', /ttachment state/.test(same));
      (mesh.material as NodeMaterial).stencilFuncMask = 1; // unused state, but part of the key
      t.equal('remedy: different code, or any unused state that is part of the key', await expectGpuError(device, draw(eightBit)), '');
    },
  },
  {
    id: '4.4', title: 'transparent materials: which attachments get blended',
    async run({ renderer }, t) {
      const glass = (outputs: Node): Mesh => {
        const m = new NodeMaterial();
        m.fragmentNode = outputs as never;
        m.transparent = true;
        m.depthWrite = false;
        const mesh = new Mesh(new PlaneGeometry(10, 10), m);
        mesh.position.z = -1;
        return mesh;
      };
      const camera = new PerspectiveCamera(90, 1, 0.1, 100);
      const rt = new RenderTarget(1, 1, { type: FloatType, format: RGBAFormat, count: 2, minFilter: NearestFilter, magFilter: NearestFilter });
      rt.textures[0].name = 'colour';
      rt.textures[1].name = 'motion';
      const draw = async (mesh: Mesh): Promise<number[]> => {
        const scene = new Scene();
        scene.add(mesh);
        renderer.setClearColor(0x000000, 1);
        renderer.setRenderTarget(rt);
        renderer.render(scene, camera);
        renderer.setRenderTarget(null);
        return [(await readTarget(renderer, rt, 0))[0], (await readTarget(renderer, rt, 1))[0]];
      };
      const outputs = (green = 0): Node => outputStruct(vec4(8, green, 0, 0.25), vec4(4, 0, 0, 0.5)) as never;
      t.near('fragmentNode = outputStruct: both attachments are blended with their own alpha', await draw(glass(outputs())), [2, 2]);
      const rule = mrt({ colour: vec4(0), motion: vec4(0) });
      rule.setBlendMode('colour', new BlendMode(MaterialBlending));
      renderer.setMRT(rule);
      t.near('the same with renderer.setMRT(mrt) that only blends "colour": motion is replaced', await draw(glass(outputs(1))), [2, 4]);
      t.near('trap: identical code drawn before without the rule keeps its old pipeline', await draw(glass(outputs())), [2, 2]);
      renderer.setMRT(null);
    },
  },
];

/** Copies a (possibly half float) texture into a float target so that pixels can be compared. */
function floatCopy(renderer: WebGPURenderer, tex: any): () => Promise<Float32Array> {
  return async () => {
    const { floatTarget, renderQuad } = await import('./kit.ts');
    const rt = floatTarget(tex.image.width, tex.image.height);
    const m = new NodeMaterial();
    m.fragmentNode = textureLoad(tex, ivec2(screenCoordinate)) as never;
    renderQuad(renderer, m, rt);
    return readTarget(renderer, rt);
  };
}
