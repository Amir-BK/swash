/** 3. wgslFn: resources as parameters, shared libraries, several results, frame globals by name. */
import { BufferNode, DepthTexture, FloatType, GreaterEqualCompare, HalfFloatType, LinearFilter, Mesh, NodeMaterial, PerspectiveCamera, PlaneGeometry, QuadMesh, RenderTarget, Scene, StorageBufferAttribute, Vector4, type Node, type WebGPURenderer } from 'three/webgpu';
import { cameraViewMatrix, float, int, modelWorldMatrix, positionLocal, renderGroup, sampler, samplerComparison, storage, struct, uniform, uniformArray, uniformTexture, uv, vec2, vec4, wgsl, wgslFn } from 'three/tsl';
import { UniformStruct } from '../../../src/gpu/struct.ts';
import { makeTexture, wrapTexture } from '../../../src/gpu/textures.ts';
import { block, fragCoord, named, namedShadow, shader } from '../bridge.ts';
import { countGpuCalls, evalFragment, expectGpuError, floatTarget, GpuSpan, readTarget, renderQuad, type Probe } from './kit.ts';

async function shaderOf(renderer: WebGPURenderer, node: Node): Promise<string> {
  const m = new NodeMaterial();
  m.fragmentNode = node as never;
  const quad = new QuadMesh(m);
  const rt = floatTarget(1, 1);
  renderer.setRenderTarget(rt);
  const { fragmentShader } = await renderer.debug.getShaderAsync(new Scene(), (quad as any).camera, quad);
  renderer.setRenderTarget(null);
  return fragmentShader!;
}

export const probes: Probe[] = [
  {
    id: '3.1', title: 'parameters, includes, consts and helpers after the entry function',
    async run({ device, renderer }, t) {
      const a = makeTexture(device, { label: 'a', width: 2, format: 'rgba16float' });
      const arr = makeTexture(device, { label: 'arr', width: 2, format: 'rgba16float', layers: 2 });
      const half = (v: number[]): Uint16Array => Uint16Array.from(v.map((x) => ({ 0: 0, 1: 0x3c00, 2: 0x4000, 3: 0x4200 } as Record<number, number>)[x]));
      device.queue.writeTexture({ texture: a }, half([1, 1, 1, 1, 2, 2, 2, 2, 1, 1, 1, 1, 2, 2, 2, 2]) as never, { bytesPerRow: 16 }, [2, 2]);
      for (let l = 0; l < 2; l++) device.queue.writeTexture({ texture: arr, origin: [0, 0, l] }, half(Array(16).fill(l + 2)) as never, { bytesPerRow: 16 }, [2, 2]);

      // One node per library: three emits it once per shader, no matter how many functions include it.
      const lib = wgsl(/* wgsl */`
const probe_GAIN: f32 = 10.0;
fn probe_scale(x: f32) -> f32 { return x * probe_GAIN; }
`);
      const f = wgslFn(/* wgsl */`
fn probe_mix(t: texture_2d<f32>, s: sampler, ta: texture_2d_array<f32>, layer: i32, p: vec2f, k0: f32, k1: f32, k2: f32, tint: vec3f) -> vec4f {
  let a = textureSampleLevel(t, s, p, 0.0).x;
  let b = textureSampleLevel(ta, s, p, layer, 0.0).x;
  return vec4f(probe_scale(a) + b + k0 + k1 + k2, probe_helper(a), probe_LOCAL, tint.z);
}
const probe_LOCAL: f32 = 7.0;
fn probe_helper(x: f32) -> f32 { return probe_scale(x) * 2.0; }
`, [lib]);
      const g = wgslFn(`fn probe_other(x: f32) -> f32 { return probe_scale(x); }`, [lib]);
      const A = uniformTexture(wrapTexture(a));
      const B = uniformTexture(wrapTexture(arr));
      const node = (f as any)({ t: A, s: sampler(A), ta: B, layer: int(1), p: vec2(0.5), k0: float(0.1), k1: uniform(0.2), k2: float(0.3), tint: vec4(0, 0, 5, 0).xyz });
      t.near('texture_2d + texture_2d_array + one sampler + scalars', (await evalFragment(renderer, node)).slice(0, 4), [18.6, 30, 7, 5], 1e-4);
      const code = await shaderOf(renderer, node.add((g as any)(float(1))));
      t.equal('library text appears once although two functions include it', code.split('fn probe_scale').length - 1, 1);
    },
  },
  {
    id: '3.2', title: 'several results: struct() against mat4x4f',
    async run({ renderer }, t) {
      const Out = struct({ colour: 'vec4', motion: 'vec2', depth: 'float' }, 'ProbeOut');
      const f = wgslFn(/* wgsl */`
fn probe_struct(x: f32) -> ProbeOut {
  var o: ProbeOut;
  o.colour = vec4f(x, x * 2.0, x * 3.0, 1.0);
  o.motion = vec2f(-x, x);
  o.depth = 0.5;
  return o;
}`, [Out as never]);
      const r = (f as any)(float(2)).toVar();
      t.near('struct members', (await evalFragment(renderer, vec4(r.get('colour').y, r.get('motion').x, r.get('depth'), 1))).slice(0, 3), [4, -2, 0.5]);
      const code = await shaderOf(renderer, vec4(r.get('colour').y, r.get('motion').x, r.get('depth'), 1));
      t.equal('a .toVar() result is computed once although three members are read', code.split('probe_struct( ').length - 1, 1);

      const m4 = wgslFn(`fn probe_m4(x: f32) -> mat4x4f { return mat4x4f(vec4f(x), vec4f(x * 2.0), vec4f(x * 3.0), vec4f(x * 4.0)); }`);
      const m = (m4 as any)(float(2)).toVar();
      t.near('mat4x4f columns', (await evalFragment(renderer, vec4(m.element(0).x, m.element(1).x, m.element(2).x, m.element(3).x))).slice(0, 4), [2, 4, 6, 8]);
    },
  },
  {
    id: '3.3', title: 'frame globals: one uniform block and named textures used by name inside WGSL',
    async run({ device, renderer }, t) {
      const U = new UniformStruct(device, 'ProbeFrame', { time: 'f32', sunDir: 'vec3f', viewProj: 'mat4x4f', waves: 'array<vec4f,3>' });
      const identity = Array.from({ length: 16 }, (_, i) => (i % 5 ? 0 : 1));
      U.set({ time: 2, sunDir: [0, 1, 0], viewProj: identity, waves: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] });

      const block = new BufferNode((U as any).f32, 'ProbeFrame', 1).setName('probeF').setGroup(renderGroup);
      const tex = makeTexture(device, { label: 'named', width: 1, format: 'rg32float' });
      device.queue.writeTexture({ texture: tex }, new Float32Array([42, 43]), { bytesPerRow: 8 }, [1, 1]);
      const height = uniformTexture(wrapTexture(tex)).setName('probeHeight');
      const shade = wgslFn(/* wgsl */`
fn probe_shade(p: vec2f) -> vec4f {
  let f = probeF.value[0];
  let h = textureSampleLevel(probeHeight, probeHeight_sampler, p, 0.0);
  return vec4f(f.time + h.x, f.sunDir.y, f.waves[2].w, (f.viewProj * vec4f(p, 0.0, 1.0)).x);
}`, [wgsl(U.wgsl), block, height] as never);
      const m = new NodeMaterial();
      m.fragmentNode = (shade as any)(uv());
      const quad = new QuadMesh(m);
      const rt = floatTarget(1, 1);
      const frame = async (): Promise<Float32Array> => { renderer.setRenderTarget(rt); quad.render(renderer); renderer.setRenderTarget(null); return readTarget(renderer, rt); };
      t.near('all members reach the shader', (await frame()).slice(0, 4), [44, 1, 12, 0.5]);
      U.set({ time: 100 });
      t.near('a CPU write is picked up by the next render()', (await frame())[0], 142);
      const n = await countGpuCalls(device, () => { renderer.setRenderTarget(rt); for (let i = 0; i < 10; i++) quad.render(renderer); renderer.setRenderTarget(null); });
      t.note(`10 renders: writeBuffer ${n.writeBuffer}, createRenderPipeline ${n.createRenderPipeline}, createBindGroup ${n.createBindGroup}`);

      // Several materials that share the block.
      const scene = new Scene();
      for (const x of [1, 2, 3]) {
        const own = new NodeMaterial();
        own.fragmentNode = (shade as any)(uv()).mul(x);
        own.vertexNode = vec4(positionLocal, 1) as never;
        const mesh = new Mesh(new PlaneGeometry(1, 1), own);
        mesh.frustumCulled = false;
        scene.add(mesh);
      }
      const camera = new PerspectiveCamera();
      const draw = (): void => { renderer.setRenderTarget(rt); renderer.render(scene, camera); renderer.setRenderTarget(null); };
      draw();
      const writes = async (body: () => void): Promise<number> => (await countGpuCalls(device, () => { body(); draw(); })).writeBuffer;
      t.note(`three materials share the block: ${await writes(() => {})} writeBuffer for an unchanged one, ${await writes(() => { U.set({ time: 7 }); })} after a change`);

      const code = await shaderOf(renderer, (shade as any)(uv()));
      t.note(code.split('\n').filter((l) => /probeF|probeHeight|struct Probe/.test(l) && !/let /.test(l)).map((l) => l.trim()).join(' | '));
      t.equal('no wasted texture sample is emitted for an include', /nodeVar\d+ = textureSample/.test(code), false);
    },
  },
  {
    id: '3.4', title: 'frame globals without a second upload: raw GPUBuffer as read-only storage',
    async run({ device, renderer }, t) {
      const U = new UniformStruct(device, 'ProbeRaw', { time: 'f32', tint: 'vec4f' });
      const raw = device.createBuffer({ label: 'raw', size: U.size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(raw, 0, new Float32Array([5, 0, 0, 0, 1, 2, 3, 4]));
      const attribute = new StorageBufferAttribute(new Float32Array(U.size / 4) as never, 1);
      (renderer as any).backend.get(attribute).buffer = raw;
      const block = (storage(attribute as never, 'ProbeRaw' as never, 1) as any).toReadOnly().setName('probeR');
      const f = wgslFn(`fn probe_raw(x: f32) -> vec4f { return vec4f(probeR.value[0].time * x, probeR.value[0].tint.yzw); }`, [wgsl(U.wgsl), block] as never);
      const node = (f as any)(float(2));
      t.near('first frame', (await evalFragment(renderer, node)).slice(0, 4), [10, 2, 3, 4]);
      device.queue.writeBuffer(raw, 0, new Float32Array([7]));
      t.near('after queue.writeBuffer on the raw buffer', (await evalFragment(renderer, node)).slice(0, 4), [14, 2, 3, 4]);
    },
  },
  {
    id: '3.5', title: 'uniformArray and a three uniform group by name',
    async run({ renderer }, t) {
      const list = uniformArray([1, 2, 3, 4], 'float').setName('probeList');
      const f = wgslFn(`fn probe_list(i: i32) -> f32 { return probeList.value[i].x; }`, [list] as never);
      let message = '';
      try { message = String((await evalFragment(renderer, vec4((f as any)(int(2)), 0, 0, 1)))[0]); } catch (e) { message = (e as Error).message; }
      t.note(`uniformArray float element 2 by name: ${message}`);
      const code = await shaderOf(renderer, vec4((f as any)(int(2)), 0, 0, 1));
      t.note(code.split('\n').filter((l) => /probeList/.test(l) || /value :/.test(l)).map((l) => l.trim()).join(' | '));
    },
  },
  {
    id: '3.6', title: 'depth texture and comparison sampler as parameters',
    async run({ renderer }, t) {
      // A depth target that holds 0.5 everywhere: rendered with a quad that writes depth.
      const depth = new DepthTexture(4, 4, FloatType);
      depth.compareFunction = GreaterEqualCompare;
      const rt = floatTarget(4, 4, true);
      rt.depthTexture = depth;
      const w = new NodeMaterial();
      w.fragmentNode = vec4(1);
      w.depthNode = float(0.5);
      renderQuad(renderer, w, rt);
      const D = uniformTexture(depth);
      const f = wgslFn(/* wgsl */`
fn probe_shadow(d: texture_depth_2d, c: sampler_comparison, p: vec2f) -> vec4f {
  return vec4f(textureSampleCompareLevel(d, c, p, 0.4), textureSampleCompareLevel(d, c, p, 0.6), textureLoad(d, vec2i(1, 1), 0), 1.0);
}`);
      t.near('compare 0.4, compare 0.6, raw', (await evalFragment(renderer, (f as any)(D, samplerComparison(D), vec2(0.5)))).slice(0, 3), [0, 1, 0.5]);
    },
  },
  {
    id: '3.7', title: 'depth texture and comparison sampler by name',
    async run({ device, renderer }, t) {
      const raw = device.createTexture({ label: 'shadow', size: [4, 4, 2], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      for (const layer of [0, 1]) {
        const enc = device.createCommandEncoder();
        enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: raw.createView({ dimension: '2d', baseArrayLayer: layer }), depthLoadOp: 'clear', depthClearValue: layer ? 0.75 : 0.25, depthStoreOp: 'store' } }).end();
        device.queue.submit([enc.finish()]);
      }
      const f = shader(/* wgsl */`
fn probe_named_shadow(d: f32) -> vec4f {
  return vec4f(textureSampleCompareLevel(probeShadow, probeShadow_sampler, vec2f(0.5), 0, d),
    textureSampleCompareLevel(probeShadow, probeShadow_sampler, vec2f(0.5), 1, d), textureLoad(probeShadow, vec2i(1), 1, 0), 1.0);
}`, namedShadow('probeShadow', Object.assign(wrapTexture(raw), { compareFunction: GreaterEqualCompare, magFilter: LinearFilter, minFilter: LinearFilter })));
      t.near('0.5 >= 0.25, 0.5 >= 0.75, raw read', (await evalFragment(renderer, f({ d: float(0.5) }))).slice(0, 3), [1, 0, 0.75]);
    },
  },
  {
    id: '3.8', title: 'GPU cost: globals as a uniform block by name against an array passed by value, 2560 x 1440',
    async run({ device, renderer }, t) {
      const W = 2560, H = 1440, SLOTS = 48;
      const values = Array.from({ length: SLOTS }, (_, i) => new Vector4(i, 1, 2, 3));
      const U = new UniformStruct(device, 'ProbeBig', { slots: `array<vec4f,${SLOTS}>` });
      U.set({ slots: values.flatMap((v) => v.toArray()) });
      const T = `array<vec4<f32>, ${SLOTS}>`;
      // The same work: 24 nested calls that each read two slots.
      const body = (read: (i: string) => string, pass: string, param: string): string => `
fn NAME_shade(${param}px: vec4f) -> vec4f { var v = vec4f(0.0); for (var i = 0; i < 24; i++) { v += NAME_a(${pass}i, px.x); } return v; }
fn NAME_a(${param}i: i32, x: f32) -> vec4f { return NAME_b(${pass}i, x) * 0.5; }
fn NAME_b(${param}i: i32, x: f32) -> vec4f { return ${read('i')} * x + ${read('i + 20')}; }`;
      const byName = shader(body((i) => `probeBig.value[0].slots[${i}]`, '', '').replaceAll('NAME', 'probe_named'), [block('probeBig', U)]);
      const byValue = shader(body((i) => `G[${i}]`, 'G, ', `G: ${T}, `).replaceAll('NAME', 'probe_value'));
      const rt = new RenderTarget(W, H, { type: HalfFloatType, depthBuffer: false });
      const quad = (node: unknown): (() => void) => {
        const m = new NodeMaterial();
        m.fragmentNode = node as never;
        const q = new QuadMesh(m);
        return () => { renderer.setRenderTarget(rt); q.render(renderer); renderer.setRenderTarget(null); };
      };
      const cost = await new GpuSpan(device).compare({ 'uniform block by name': quad(byName({ px: fragCoord })), 'array by value': quad(byValue({ G: uniformArray(values as never, 'vec4'), px: fragCoord })) });
      for (const [k, v] of Object.entries(cost)) t.note(`${k.padEnd(24)} ${v.toFixed(3)} ms`);
      rt.dispose();
    },
  },
  {
    id: '3.9', title: 'names: reserved words and the globals of three',
    async run({ device, renderer }, t) {
      const tex = makeTexture(device, { label: 'one', width: 1, format: 'r32float' });
      device.queue.writeTexture({ texture: tex }, new Float32Array([5]), { bytesPerRow: 4 }, [1, 1]);
      const works = async (name: string): Promise<boolean> => {
        let value = 0;
        const read = shader(`fn probe_name_${name}(model: mat4x4f, view: mat4x4f) -> vec4f { return vec4f(textureLoad(${name}, vec2i(0), 0).x * model[0].x, F.value[0].time * view[0].x, 0.0, 1.0); }`, [named(name, wrapTexture(tex)), block('F', U)]);
        await expectGpuError(device, async () => { value = (await evalFragment(renderer, read({ model: modelWorldMatrix, view: cameraViewMatrix })))[0]; });
        return value === 5;
      };
      const U = new UniformStruct(device, 'ProbeNames', { time: 'f32' });
      const broken: string[] = [], fine: string[] = [];
      for (const name of ['height', 'sample', 'frame', 'camera', 'output', 'object', 'render', 'varyings', 'filter', 'pass', 'patch', 'target', 'set', 'get', 'ref', 'type', 'shared', 'common', 'resource', 'smooth', 'layout', 'active', 'move', 'mod'])
        (await works(name) ? fine : broken).push(name);
      t.note(`usable as a global name: ${fine.join(', ')}`);
      t.note(`not usable: ${broken.join(', ')}`);
      t.isTrue('reserved WGSL words and the uniform structs of three fail', ['filter', 'pass', 'patch', 'target', 'set', 'object', 'render', 'output'].every((n) => broken.includes(n)));
    },
  },
];
