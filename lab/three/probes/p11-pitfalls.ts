/** 11. Compile hitches, updates, resizing, disposing. */
import { HalfFloatType, Mesh, NodeMaterial, PerspectiveCamera, PlaneGeometry, QuadMesh, RenderTarget, Scene } from 'three/webgpu';
import { screenCoordinate, uniform, uniformTexture, vec2, vec4, wgslFn } from 'three/tsl';
import { makeTexture, wrapTexture } from '../../../src/gpu/textures.ts';
import { rawTexture } from '../bridge.ts';
import { countGpuCalls, floatTarget, readTarget, renderQuad, type Probe } from './kit.ts';

let serial = 0;
/** A shader that is different every time, so that no driver cache helps. */
function costly(): NodeMaterial {
  const id = `${Date.now() % 1e6}_${serial++}`;
  const body = Array.from({ length: 60 }, (_, i) => `for (var i${i} = 0; i${i} < 8; i${i}++) { v = v * mat2x2f(cos(v.x * ${(i + serial * 0.37).toFixed(3)}), -sin(v.y), sin(v.y), cos(v.x)) + ${(Math.random()).toFixed(5)}; }`).join('\n');
  const f = wgslFn(`fn probe_costly_${id}(p: vec2f) -> vec4f { var v = p; ${body} return vec4f(v, 0.0, 1.0); }`);
  const m = new NodeMaterial();
  m.fragmentNode = (f as any)(screenCoordinate);
  return m;
}

export const probes: Probe[] = [
  {
    id: '11.1', title: 'first use of a heavy material: render() against compileAsync()',
    async run({ device, renderer }, t) {
      const camera = new PerspectiveCamera();
      const rt = new RenderTarget(64, 64, { type: HalfFloatType });
      const sceneWith = (m: NodeMaterial): Scene => { const s = new Scene(); const mesh = new Mesh(new PlaneGeometry(), m); mesh.position.z = -2; s.add(mesh); return s; };
      /** Longest wait of a trivial submit per animation frame while `body` is in progress: the hitch the user sees. */
      const hitch = async (body: () => unknown): Promise<[longest: number, total: number]> => {
        let longest = 0, running = true;
        const t0 = performance.now();
        const work = Promise.resolve(body()).then(() => device.queue.onSubmittedWorkDone()).then(() => { running = false; });
        while (running) {
          const a = performance.now();
          device.queue.submit([device.createCommandEncoder().finish()]);
          await device.queue.onSubmittedWorkDone();
          longest = Math.max(longest, performance.now() - a);
          await new Promise((r) => setTimeout(r, 4));
        }
        await work;
        return [longest, performance.now() - t0];
      };
      renderer.setRenderTarget(rt);
      const cold = sceneWith(costly());
      const a = performance.now();
      renderer.render(cold, camera);
      const js = performance.now() - a;
      const [longest] = await hitch(() => {});
      t.note(`cold render(): JS returns after ${js.toFixed(1)} ms, but the GPU queue stalls for ${longest.toFixed(0)} ms`);
      const warm = sceneWith(costly());
      const [l2, total] = await hitch(() => { renderer.setRenderTarget(rt); return renderer.compileAsync(warm, camera); });
      t.note(`compileAsync(): ready after ${total.toFixed(0)} ms, longest queue stall meanwhile ${l2.toFixed(1)} ms`);
      const n = await countGpuCalls(device, () => renderer.render(warm, camera));
      t.equal('pipelines created by render() after compileAsync with the same target', n.createRenderPipeline, 0);

      const other = new RenderTarget(64, 64, { type: HalfFloatType, samples: 4 });
      renderer.setRenderTarget(other);
      const n2 = await countGpuCalls(device, () => renderer.render(warm, camera));
      t.equal('the same material in a target with another sample count compiles again', n2.createRenderPipeline, 1);
      renderer.setRenderTarget(null);
    },
  },
  {
    id: '11.2', title: 'resizing a target that other materials sample',
    async run({ renderer }, t) {
      const src = floatTarget(2, 2);
      const fill = new NodeMaterial();
      const v = uniform(1);
      fill.fragmentNode = vec4(v, 0, 0, 1) as never;
      const reader = new NodeMaterial();
      const f = wgslFn(`fn probe_size(t: texture_2d<f32>) -> vec4f { return vec4f(textureLoad(t, vec2i(0), 0).x, vec2f(textureDimensions(t)), 1.0); }`);
      reader.fragmentNode = (f as any)(uniformTexture(src.texture));
      const out = floatTarget(1, 1);
      renderQuad(renderer, fill, src); renderQuad(renderer, reader, out);
      t.near('before', (await readTarget(renderer, out)).slice(0, 3), [1, 2, 2]);
      const raw = rawTexture(renderer, src.texture);
      src.setSize(8, 4);
      v.value = 5;
      renderQuad(renderer, fill, src); renderQuad(renderer, reader, out);
      t.near('after setSize(8, 4): the sampling material follows by itself', (await readTarget(renderer, out)).slice(0, 3), [5, 8, 4]);
      t.equal('its GPUTexture is a new one, raw views and bind groups are stale', rawTexture(renderer, src.texture) === raw, false);
    },
  },
  {
    id: '11.3', title: 'objects created per frame leak render objects',
    async run({ device, renderer }, t) {
      const count = (): number => (renderer as any)._objects._renderObjects.size;
      const m = new NodeMaterial();
      m.fragmentNode = vec4(1) as never;
      const rt = floatTarget(1, 1);
      renderer.setRenderTarget(rt);
      const before = count();
      for (let i = 0; i < 50; i++) new QuadMesh(m).render(renderer);
      t.equal('50 times new QuadMesh(material).render(): render objects added', count() - before, 50);
      const n = await countGpuCalls(device, () => { const q = new QuadMesh(m); for (let i = 0; i < 50; i++) q.render(renderer); });
      t.note(`one QuadMesh rendered 50 times: ${JSON.stringify(n)}`);
      m.dispose();
      t.equal('material.dispose() removes them', count() - before, 0);
      renderer.setRenderTarget(null);
    },
  },
  {
    id: '11.4', title: 'a TSL node created per frame recompiles, a uniform does not',
    async run({ device, renderer }, t) {
      const m = new NodeMaterial();
      const k = uniform(0);
      m.fragmentNode = vec4(k, 0, 0, 1) as never;
      const q = new QuadMesh(m);
      const rt = floatTarget(1, 1);
      renderer.setRenderTarget(rt);
      q.render(renderer);
      const a = await countGpuCalls(device, () => { for (let i = 0; i < 20; i++) { k.value = i; q.render(renderer); } });
      t.equal('20 uniform changes: shader modules', a.createShaderModule, 0);
      const b = await countGpuCalls(device, () => { for (let i = 0; i < 20; i++) { m.fragmentNode = vec4(i / 3, 0, 0, 1) as never; m.needsUpdate = true; q.render(renderer); } });
      t.note(`20 new node graphs with needsUpdate: ${b.createShaderModule} shader modules, ${b.createRenderPipeline} pipelines`);
      m.fragmentNode = vec4(123, 0, 0, 1) as never; // needsUpdate forgotten
      q.render(renderer);
      t.note(`node replaced without needsUpdate reads ${(await readTarget(renderer, rt))[0]}`);
      renderer.setRenderTarget(null);
    },
  },
  {
    id: '11.5', title: 'destroying a raw texture that a material still uses',
    async run({ device, renderer }, t) {
      const a = makeTexture(device, { label: 'gone', width: 1, format: 'rgba32float' });
      const node = uniformTexture(wrapTexture(a));
      const m = new NodeMaterial();
      m.fragmentNode = (node as any).sample(vec2(0.5));
      const q = new QuadMesh(m);
      const rt = floatTarget(1, 1);
      renderer.setRenderTarget(rt);
      q.render(renderer);
      const b = makeTexture(device, { label: 'bigger', width: 4, format: 'rgba32float' });
      device.queue.writeTexture({ texture: b }, new Float32Array(64).fill(3), { bytesPerRow: 64 }, [4, 4]);
      const old = node.value;
      node.value = wrapTexture(b) as never;
      old.dispose();
      a.destroy();
      const n = await countGpuCalls(device, () => q.render(renderer));
      renderer.setRenderTarget(null);
      t.near('new wrapper assigned, old one disposed, old GPUTexture destroyed', (await readTarget(renderer, rt))[0], 3);
      t.equal('pipelines created', n.createRenderPipeline, 0);
    },
  },
];
