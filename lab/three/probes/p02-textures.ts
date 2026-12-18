/** 2. Raw GPUTextures inside three.js materials: formats, filtering, mips, array layers, ping-pong. */
import { ExternalTexture, LessEqualCompare, LinearFilter, Mesh, NodeMaterial, OrthographicCamera, PlaneGeometry, QuadMesh, Scene, type Texture } from 'three/webgpu';
import { float, int, ivec2, sampler, samplerComparison, texture, textureLoad, uniformTexture, varying, vec2, vec4, wgslFn, positionGeometry } from 'three/tsl';
import { makeTexture, wrapTexture, PingPong } from '../../../src/gpu/textures.ts';
import { countGpuCalls, evalFragment, expectGpuError, floatTarget, readTarget, type Probe } from './kit.ts';
import { named, shader } from '../bridge.ts';

type Fmt = 'r32float' | 'rg32float' | 'rgba32float' | 'rgba16float' | 'rg16float' | 'r16float';
const CHANNELS: Record<Fmt, number> = { r32float: 1, rg32float: 2, rgba32float: 4, r16float: 1, rg16float: 2, rgba16float: 4 };

function toHalf(v: number): number {
  const f = new Float32Array([v]);
  const i = new Uint32Array(f.buffer)[0];
  const sign = (i >> 16) & 0x8000, e = ((i >> 23) & 255) - 112, m = (i >> 13) & 1023;
  return v === 0 ? 0 : sign | (e << 10) | m;
}

/** Fills one subresource: channel c of texel (x, y) = f(x, y, c). */
function fill(device: GPUDevice, tex: GPUTexture, f: (x: number, y: number, c: number) => number, mip = 0, layer = 0): void {
  const format = tex.format as Fmt;
  const n = CHANNELS[format], half = format.includes('16');
  const w = Math.max(1, tex.width >> mip), h = Math.max(1, tex.height >> mip);
  const data = half ? new Uint16Array(w * h * n) : new Float32Array(w * h * n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < n; c++) data[(y * w + x) * n + c] = half ? toHalf(f(x, y, c)) : f(x, y, c);
  device.queue.writeTexture({ texture: tex, mipLevel: mip, origin: [0, 0, layer] }, data, { bytesPerRow: w * n * (half ? 2 : 4), rowsPerImage: h }, [w, h]);
}

/** Draws one full target triangle pair whose colour is computed in the VERTEX stage and passed on as a varying. */
async function evalVertex(renderer: any, node: any): Promise<Float32Array> {
  const m = new NodeMaterial();
  m.vertexNode = vec4(positionGeometry.xy.mul(2), 0.5, 1);
  m.fragmentNode = varying(node);
  const mesh = new Mesh(new PlaneGeometry(1, 1), m);
  mesh.frustumCulled = false;
  const scene = new Scene();
  scene.add(mesh);
  const rt = floatTarget(1, 1);
  renderer.setRenderTarget(rt);
  renderer.render(scene, new OrthographicCamera());
  renderer.setRenderTarget(null);
  return readTarget(renderer, rt);
}

export const probes: Probe[] = [
  {
    id: '2.1', title: 'formats with linear filtering, fragment and vertex stage',
    async run({ device, renderer }, t) {
      for (const format of ['r32float', 'rg32float', 'rgba32float', 'r16float', 'rg16float', 'rgba16float'] as Fmt[]) {
        const tex = makeTexture(device, { label: format, width: 4, format, storage: format !== 'r16float' && format !== 'rg16float' });
        fill(device, tex, (x, y, c) => x + y * 10 + c * 100);
        const n = CHANNELS[format];
        // uv 0.5 lies exactly between texel 1 and 2 on both axes: 1.5 + 15.
        // texture() of a single-channel texture has the TSL type float, so writing it to a vec4 output splats it.
        const want = n === 1 ? [16.5, 16.5, 16.5, 16.5] : [16.5, 116.5, n > 2 ? 216.5 : 0, n > 3 ? 316.5 : 1];
        const tx = wrapTexture(tex);
        t.near(`${format} texture() fragment`, (await evalFragment(renderer, texture(tx, vec2(0.5)) as never)).slice(0, 4), want, 0.07);
        t.near(`${format} texture() vertex  `, (await evalVertex(renderer, texture(tx, vec2(0.5)))).slice(0, 4), want, 0.07);
        t.near(`${format} textureLoad(2,1) fragment`, (await evalFragment(renderer, textureLoad(tx, ivec2(2, 1)) as never)).slice(0, 1), [12]);
        t.near(`${format} textureLoad(2,1) vertex  `, (await evalVertex(renderer, textureLoad(tx, ivec2(2, 1)))).slice(0, 1), [12]);
        tex.destroy();
      }
    },
  },
  {
    id: '2.2', title: 'mip chain',
    async run({ device, renderer }, t) {
      const tex = makeTexture(device, { label: 'mips', width: 8, format: 'rgba16float', mips: 4 });
      for (let mip = 0; mip < 4; mip++) fill(device, tex, () => mip + 1, mip);
      const tx = wrapTexture(tex);
      t.near('texture().level(1.5) is trilinear', (await evalFragment(renderer, (texture(tx, vec2(0.5)) as any).level(float(1.5)))).slice(0, 1), [2.5], 1e-2);
      t.near('textureLoad level 2', (await evalFragment(renderer, (textureLoad(tx, ivec2(0, 0)) as any).level(int(2)))).slice(0, 1), [3]);
      t.near('vertex .level(3)', (await evalVertex(renderer, (texture(tx, vec2(0.5)) as any).level(float(3)))).slice(0, 1), [4]);
    },
  },
  {
    id: '2.3', title: '2d-array textures with mips through wrapTexture',
    async run({ device, renderer }, t) {
      const tex = makeTexture(device, { label: 'array', width: 4, format: 'rgba16float', layers: 3, mips: 2 });
      for (let l = 0; l < 3; l++) for (let mip = 0; mip < 2; mip++) fill(device, tex, (x) => l * 10 + x * 0.5 + mip * 100, mip, l);
      const fn = wgslFn(`fn arr(t: texture_2d_array<f32>, s: sampler, layer: i32) -> vec4f { return textureSampleLevel(t, s, vec2f(0.5), layer, 0.0); }`);

      const tx = wrapTexture(tex);
      const node = texture(tx, vec2(0.5)) as any;
      t.near('texture().depth(2).level(0)', (await evalFragment(renderer, node.depth(int(2)).level(float(0)))).slice(0, 1), [20.75], 2e-2);
      t.near('level 1 of layer 1', (await evalFragment(renderer, node.depth(int(1)).level(float(1)))).slice(0, 1), [110.25], 7e-2);
      t.near('vertex stage .depth(1)', (await evalVertex(renderer, node.depth(int(1)))).slice(0, 1), [10.75], 1e-2);
      const tn = uniformTexture(tx);
      t.near('texture_2d_array<f32> into wgslFn', (await evalFragment(renderer, (fn as any)(tn, sampler(tn), int(2)))).slice(0, 1), [20.75], 2e-2);

      // What isArrayTexture is for: ExternalTexture does not look at the GPUTexture itself.
      const flat = Object.assign(wrapTexture(tex), { isArrayTexture: false });
      const sn = uniformTexture(flat);
      const message = await expectGpuError(device, () => evalFragment(renderer, (fn as any)(sn, sampler(sn), int(2))));
      t.isTrue('without isArrayTexture nothing compiles', /texture_2d/.test(message), message.split('\n')[0]);
    },
  },
  {
    id: '2.4', title: 'ping-pong: swap node.value, no pipeline work',
    async run({ device, renderer }, t) {
      const pp = new PingPong(device, { label: 'pp', width: 4, format: 'rgba32float' });
      fill(device, pp.a, () => 1);
      fill(device, pp.b, () => 2);
      const wrapped = new Map<GPUTexture, Texture>([[pp.a, wrapTexture(pp.a)], [pp.b, wrapTexture(pp.b)]]);
      const state = uniformTexture(wrapped.get(pp.read)!);
      const fn = wgslFn(`fn pp(t: texture_2d<f32>, s: sampler) -> vec4f { return textureSampleLevel(t, s, vec2f(0.5), 0.0); }`);
      const m = new NodeMaterial();
      m.fragmentNode = (fn as any)(state, sampler(state));
      const quad = new QuadMesh(m);
      const rt = floatTarget(1, 1);
      const frame = (): void => { renderer.setRenderTarget(rt); quad.render(renderer); renderer.setRenderTarget(null); };
      const got: number[] = [];
      for (let i = 0; i < 4; i++) {
        state.value = wrapped.get(pp.read)!;
        frame();
        got.push((await readTarget(renderer, rt))[0]);
        pp.swap();
      }
      t.near('reads follow the swap', got, [1, 2, 1, 2]);
      const n = await countGpuCalls(device, () => { for (let i = 0; i < 100; i++) { state.value = wrapped.get(pp.read)!; frame(); pp.swap(); } });
      t.equal('100 swaps: createRenderPipeline', n.createRenderPipeline, 0);
      t.equal('100 swaps: createShaderModule', n.createShaderModule, 0);
      t.equal('100 swaps: createBindGroup (both combinations are cached)', n.createBindGroup, 0);
      t.note(`100 swapped frames: ${JSON.stringify(n)}`);
    },
  },
  {
    id: '2.5', title: 'replacing the GPUTexture behind a wrapper',
    async run({ device, renderer }, t) {
      const make = (v: number): GPUTexture => { const x = makeTexture(device, { label: `swap${v}`, width: 2, format: 'r32float' }); fill(device, x, () => v); return x; };
      const a = make(1), b = make(2);
      const tx = wrapTexture(a) as unknown as ExternalTexture;
      const m = new NodeMaterial();
      m.fragmentNode = vec4((texture(tx as never, vec2(0.5)) as any).r, 0, 0, 1);
      const quad = new QuadMesh(m);
      const rt = floatTarget(1, 1);
      const frame = async (): Promise<number> => { renderer.setRenderTarget(rt); quad.render(renderer); renderer.setRenderTarget(null); return (await readTarget(renderer, rt))[0]; };
      t.near('before', await frame(), 1);
      (tx as any).sourceTexture = b;
      t.note(`only sourceTexture changed: still reads ${await frame()}`);
      tx.needsUpdate = true;
      let message = 'no error';
      try { message = `no error, reads ${await frame()}`; } catch (e) { message = (e as Error).message; }
      t.note(`sourceTexture + needsUpdate: ${message}`);
    },
  },
  {
    id: '2.6', title: 'nearest filter means textureLoad and no sampler binding',
    async run({ device, renderer }, t) {
      const tex = makeTexture(device, { label: 'nearest', width: 2, format: 'r32float' });
      fill(device, tex, (x) => x);
      for (const filter of ['linear', 'nearest'] as const) {
        const m = new NodeMaterial();
        m.fragmentNode = vec4((texture(wrapTexture(tex, { filter }), vec2(0.5)) as any).r, 0, 0, 1);
        const quad = new QuadMesh(m);
        const rt = floatTarget(1, 1);
        renderer.setRenderTarget(rt);
        quad.render(renderer);
        const scene = new Scene();
        const { fragmentShader } = await renderer.debug.getShaderAsync(scene, (quad as any).camera, quad);
        renderer.setRenderTarget(null);
        t.note(`${filter}: ${fragmentShader!.split('\n').filter((l) => /nodeUniform|texture(Sample|Load)/.test(l)).map((l) => l.trim()).join(' | ')}`);
        t.note(`${filter}: value ${(await readTarget(renderer, rt))[0]}`);
      }
    },
  },
  {
    id: '2.7', title: 'raw depth32float textures (2d and array) with raw reads and a comparison sampler',
    async run({ device, renderer }, t) {
      const depth = device.createTexture({ label: 'raw depth', size: [4, 4, 2], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      const enc = device.createCommandEncoder();
      [0.25, 0.75].forEach((v, layer) => enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: depth.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 }), depthClearValue: v, depthLoadOp: 'clear', depthStoreOp: 'store' } }).end());
      device.queue.submit([enc.finish()]);
      const compared = Object.assign(wrapTexture(depth), { compareFunction: LessEqualCompare, magFilter: LinearFilter, minFilter: LinearFilter });
      const D = uniformTexture(compared as never);
      const f = wgslFn(/* wgsl */`
fn probe_rawdepth(d: texture_depth_2d_array, c: sampler_comparison) -> vec4f {
  return vec4f(textureLoad(d, vec2i(1), 0, 0), textureLoad(d, vec2i(1), 1, 0),
               textureSampleCompareLevel(d, c, vec2f(0.5), 0, 0.5), textureSampleCompareLevel(d, c, vec2f(0.5), 1, 0.5));
}`);
      t.near('layer 0, layer 1, compare 0.5 <= 0.25, compare 0.5 <= 0.75', (await evalFragment(renderer, (f as any)(D, samplerComparison(D)))).slice(0, 4), [0.25, 0.75, 0, 1]);
      const R = uniformTexture(wrapTexture(depth) as never);
      const g = wgslFn(`fn probe_rawdepth2(d: texture_depth_2d_array) -> vec4f { return vec4f(textureLoad(d, vec2i(1), 1, 0)); }`);
      t.near('plain wrapTexture: textureLoad only, no sampler', (await evalFragment(renderer, (g as any)(R))).slice(0, 1), [0.75]);
    },
  },
  {
    id: '2.8', title: 'one sampler for many textures (a stage has only 16 sampler slots)',
    async run({ device, renderer }, t) {
      const textures = ['r32float', 'rgba16float', 'rg32float'].map((format, i) => {
        const tex = makeTexture(device, { label: format, width: 2, format: format as Fmt });
        fill(device, tex, (x) => x + 10 * i);
        return tex;
      });
      const count = async (filter: 'linear' | 'nearest'): Promise<[number, number[]]> => {
        const nodes = textures.map((tex, i) => named(`probeT${i}`, wrapTexture(tex, { filter: i === 0 ? 'linear' : filter })));
        const f = shader(`fn probe_shared() -> vec4f {
  let uv = vec2f(0.5);
  return vec4f(textureSampleLevel(probeT0, probeT0_sampler, uv, 0.0).x, textureSampleLevel(probeT1, probeT0_sampler, uv, 0.0).x, textureSampleLevel(probeT2, probeT0_sampler, uv, 0.0).x, 1.0);
}`, nodes);
        const m = new NodeMaterial();
        m.fragmentNode = f({});
        const quad = new QuadMesh(m);
        const rt = floatTarget(1, 1);
        renderer.setRenderTarget(rt);
        quad.render(renderer);
        const { fragmentShader } = await renderer.debug.getShaderAsync(new Scene(), (quad as any).camera, quad);
        renderer.setRenderTarget(null);
        return [fragmentShader!.match(/: sampler;/g)!.length, [...(await readTarget(renderer, rt)).slice(0, 3)]];
      };
      const [all, a] = await count('linear'), [one, b] = await count('nearest');
      t.equal('all wrapped with filter linear: sampler slots', all, 3);
      t.equal('only the first one linear, the rest nearest: sampler slots', one, 1);
      t.near('values are filtered all the same', b, a);
    },
  },
];
