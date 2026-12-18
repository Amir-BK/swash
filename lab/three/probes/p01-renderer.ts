/** 1. Renderer on an app-owned device: exact values in float targets, submit order. */
import { ACESFilmicToneMapping, DepthTexture, Mesh, NodeMaterial, NoToneMapping, PerspectiveCamera, PlaneGeometry, Scene, WebGPURenderer } from 'three/webgpu';
import { texture, uniform, vec4 } from 'three/tsl';
import { rawTexture } from '../bridge.ts';
import { Kernel } from '../../../src/gpu/kernel.ts';
import { UniformStruct } from '../../../src/gpu/struct.ts';
import { makeTexture, wrapTexture } from '../../../src/gpu/textures.ts';
import { countGpuCalls, evalFragment, floatTarget, readTarget, renderQuad, type Probe } from './kit.ts';

export const probes: Probe[] = [
  {
    id: '1.1', title: 'own device, values survive in float targets',
    async run({ device, renderer }, t) {
      t.equal('renderer.backend.device is our device', (renderer as any).backend.device === device, true);
      t.equal('reversedDepthBuffer', (renderer as any).reversedDepthBuffer, true);
      t.near('fragmentNode writes are raw (no tone mapping, no sRGB, no clamp)', (await evalFragment(renderer, vec4(8.5, -2, 0.001, 0.25))).slice(0, 4), [8.5, -2, 0.001, 0.25], 1e-6);

      renderer.toneMapping = ACESFilmicToneMapping;
      t.near('tone mapping does not touch render targets either', (await evalFragment(renderer, vec4(8.5, -2, 0.001, 0.25))).slice(0, 4), [8.5, -2, 0.001, 0.25], 1e-6);
      renderer.toneMapping = NoToneMapping;

      const rt = floatTarget(1, 1);
      const m = new NodeMaterial();
      m.colorNode = vec4(8.5, -2, 0.001, 0.25);
      renderQuad(renderer, m, rt);
      t.near('colorNode output on an opaque material is clamped to >= 0 and alpha forced to 1', (await readTarget(renderer, rt)).slice(0, 4), [8.5, 0, 0.001, 1], 1e-6);
    },
  },
  {
    id: '1.2', title: 'JS call order equals GPU order across raw submits and renderer.render()',
    async run({ device, renderer }, t) {
      const tex = makeTexture(device, { label: 'order', width: 1, format: 'r32float' });
      const U = new UniformStruct(device, 'P', { v: 'f32' });
      const k = new Kernel(device, {
        label: 'order.write',
        code: `${U.wgsl}
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var dst: texture_storage_2d<r32float, write>;
@compute @workgroup_size(1) fn main() { textureStore(dst, vec2u(0), vec4f(p.v)); }`,
      });
      const groups = k.group({ p: U, dst: tex });
      const write = (v: number, submit = true): GPUCommandBuffer => {
        U.set({ v }).flush();
        const enc = device.createCommandEncoder();
        const pass = enc.beginComputePass();
        k.dispatch(pass, groups, 1);
        pass.end();
        const cb = enc.finish();
        if (submit) device.queue.submit([cb]);
        return cb;
      };
      const add = uniform(0);
      const m = new NodeMaterial();
      m.fragmentNode = vec4(texture(wrapTexture(tex, { filter: 'nearest' })).r.add(add as never), 0, 0, 1);
      const targets = [0, 1, 2, 3].map(() => floatTarget(1, 1));

      write(1); add.value = 10; renderQuad(renderer, m, targets[0]);
      write(2); add.value = 20; renderQuad(renderer, m, targets[1]);
      write(3); add.value = 30; renderQuad(renderer, m, targets[2]);
      const pending = write(4, false); add.value = 40; renderQuad(renderer, m, targets[3]);
      device.queue.submit([pending]);
      const got: number[] = [];
      for (const rt of targets) got.push((await readTarget(renderer, rt))[0]);
      t.near('compute 1/render/compute 2/render/compute 3/render, then a late submit', got, [11, 22, 33, 43]);

      const n = await countGpuCalls(device, () => renderQuad(renderer, m, targets[0]));
      t.equal('render() submits exactly one command buffer', n.submit, 1);
      t.note(`GPU calls of one warmed-up render(): ${JSON.stringify(n)}`);
      tex.destroy();
    },
  },
  {
    id: '1.3', title: 'who owns camera.projectionMatrix',
    async run({ renderer }, t) {
      const edited = (camera: PerspectiveCamera): number => {
        camera.projectionMatrix.elements[8] = 0.5;
        renderer.setRenderTarget(target);
        renderer.render(new Scene(), camera);
        renderer.setRenderTarget(null);
        return camera.projectionMatrix.elements[8];
      };
      const target = floatTarget(1, 1, true);
      const fresh = new PerspectiveCamera(50, 1, 0.1, 100);
      t.near('first render() with a new camera recomputes the matrix, a manual edit is lost', edited(fresh), 0);
      t.near('the second render() leaves it alone', edited(fresh), 0.5);
      const prepared = new PerspectiveCamera(50, 1, 0.1, 100);
      prepared.coordinateSystem = renderer.coordinateSystem;
      (prepared as any)._reversedDepth = renderer.reversedDepthBuffer;
      prepared.updateProjectionMatrix();
      t.near('with both flags set beforehand the first edit survives as well', edited(prepared), 0.5);
      const p = prepared.projectionMatrix.elements;
      const distance = 7, depth = (p[10] * -distance + p[14]) / distance;
      t.near('reversed perspective: distance = m[14] / (depth + m[10])', p[14] / (depth + p[10]), distance);
    },
  },
  {
    id: '1.4', title: 'depth comparison and polygon offset keep their meaning when depth is reversed',
    async run({ device }, t) {
      for (const reversedDepthBuffer of [true, false]) {
        const renderer = new WebGPURenderer({ device, canvas: document.createElement('canvas'), reversedDepthBuffer } as never);
        await renderer.init();
        const scene = new Scene();
        const plane = (value: number, z: number, order: number, edit: (m: NodeMaterial) => void = () => {}): void => {
          const m = new NodeMaterial();
          m.fragmentNode = vec4(value, 0, 0, 1) as never;
          edit(m);
          const mesh = new Mesh(new PlaneGeometry(50, 50), m);
          mesh.position.z = z;
          mesh.renderOrder = order;
          scene.add(mesh);
        };
        const target = floatTarget(1, 1, true);
        const shot = async (): Promise<number> => {
          renderer.setRenderTarget(target);
          renderer.render(scene, new PerspectiveCamera(50, 1, 0.1, 100));
          const v = (await readTarget(renderer, target))[0];
          scene.clear();
          return v;
        };
        plane(1, -5, 0);
        plane(2, -9, 1);
        const nearWins = await shot();
        plane(1, -5, 0);
        plane(2, -5, 1, (m) => { m.polygonOffset = true; m.polygonOffsetFactor = m.polygonOffsetUnits = 4; }); // pushed away
        const pushed = await shot();
        plane(1, -5, 0);
        plane(2, -4.9, 1, (m) => { m.polygonOffset = true; m.polygonOffsetFactor = m.polygonOffsetUnits = -4; });
        t.near(`${reversedDepthBuffer ? 'reversed' : 'standard'}: nearest wins, positive offset pushes back, negative pulls forward`, [nearWins, pushed, await shot()], [1, 1, 2]);
      }
    },
  },
  {
    id: '1.5', title: 'init(), error handler, default depth format',
    async run({ device }, t) {
      const mine = (): void => {};
      const previous = device.onuncapturederror;
      device.onuncapturederror = mine;
      const r = new WebGPURenderer({ device, canvas: document.createElement('canvas'), reversedDepthBuffer: true } as never);
      let message = '';
      try { r.render(new Scene(), new PerspectiveCamera()); } catch (e) { message = (e as Error).message; }
      t.isTrue('render() before init() throws', message.includes('before the backend is initialized'), message);
      await r.init();
      t.equal('init() replaces device.onuncapturederror', device.onuncapturederror === mine, false);
      device.onuncapturederror = previous;

      const format = (depth?: DepthTexture): string => {
        const rt = floatTarget(4, 4, true);
        if (depth) rt.depthTexture = depth;
        r.initRenderTarget(rt);
        return rawTexture(r, rt.depthTexture ?? (r as any)._textures.get(rt).depthTexture).format;
      };
      t.equal('depth buffer that three creates with reversed depth', format(), 'depth32float');
      t.equal('new DepthTexture(w, h) without a type', format(new DepthTexture(4, 4)), 'depth24plus');
    },
  },
];
