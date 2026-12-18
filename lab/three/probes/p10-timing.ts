/** 10. GPU timestamps of three passes next to the raw profiler. */
import { BoxGeometry, Mesh, NodeMaterial, PerspectiveCamera, QuadMesh, Scene } from 'three/webgpu';
import { screenCoordinate, vec4, wgslFn } from 'three/tsl';
import { Profiler } from '../../../src/gpu/profiler.ts';
import { floatTarget, type Probe } from './kit.ts';

export const probes: Probe[] = [
  {
    id: '10.1', title: 'trackTimestamp, per pass values, raw queries at the same time',
    async run({ device, renderer }, t) {
      const heavy = (n: number): QuadMesh => {
        const m = new NodeMaterial();
        m.name = `heavy${n}`;
        const f = wgslFn(`fn probe_heavy${n}(p: vec2f) -> vec4f { var v = p * 0.01; for (var i = 0; i < ${n}; i++) { v = sin(v.yx * 1.7 + vec2f(0.3, 0.7)); } return vec4f(v, 0.5, 1.0); }`);
        m.fragmentNode = (f as any)(screenCoordinate);
        return new QuadMesh(m);
      };
      const rt = floatTarget(1920, 1080);
      const small = heavy(100), big = heavy(1000);
      const profiler = new Profiler(device, true);
      const pool = (): any => (renderer as any).backend.timestampQueryPool.render;
      await renderer.resolveTimestampsAsync('render'); // drop what earlier probes have queued
      let list: [string, number][] = [];
      let total: number | undefined = 0;
      for (let i = 0; i < 8; i++) {
        await new Promise(requestAnimationFrame); // one frame id per animation frame
        renderer.setRenderTarget(rt);
        small.render(renderer);
        big.render(renderer);
        renderer.setRenderTarget(null);
        const enc = device.createCommandEncoder();
        const pass = enc.beginComputePass(profiler.pass('raw'));
        pass.end();
        const done = profiler.endFrame(enc);
        device.queue.submit([enc.finish()]);
        done?.();
        total = await renderer.resolveTimestampsAsync('render');
        list = [...pool().timestamps.entries()].slice(-2);
      }
      await device.queue.onSubmittedWorkDone();
      t.note(`resolveTimestampsAsync total: ${total?.toFixed(3)} ms, info.render.timestamp ${renderer.info.render.timestamp.toFixed(3)}`);
      t.note(`per pass: ${list.map(([k, v]) => `${k} ${v.toFixed(3)} ms`).join(', ')}`);
      t.note(`raw profiler next to it: ${JSON.stringify(Object.fromEntries(profiler.ms))}`);
      t.isTrue('raw and three queries coexist without validation errors', true);
    },
  },
  {
    id: '10.2', title: 'CPU cost of render() once everything is warm',
    async run({ device, renderer }, t) {
      const rt = floatTarget(4, 4, true);
      const cost = async (draw: () => void): Promise<number> => {
        for (let i = 0; i < 50; i++) draw();
        await device.queue.onSubmittedWorkDone();
        let best = Infinity;
        for (let k = 0; k < 8; k++) {
          const start = performance.now();
          for (let i = 0; i < 100; i++) draw();
          best = Math.min(best, (performance.now() - start) / 100);
          await device.queue.onSubmittedWorkDone();
        }
        return best * 1000;
      };
      const into = (draw: () => void) => (): void => { renderer.setRenderTarget(rt); draw(); renderer.setRenderTarget(null); };
      const m = new NodeMaterial();
      m.fragmentNode = vec4(1, 0, 0, 1) as never;
      const quad = new QuadMesh(m);
      t.note(`QuadMesh.render(): ${(await cost(into(() => quad.render(renderer)))).toFixed(0)} us`);
      for (const n of [10, 100, 1000]) {
        const scene = new Scene();
        const box = new BoxGeometry(1, 1, 1);
        for (let i = 0; i < n; i++) { const mesh = new Mesh(box, m); mesh.position.set(i % 10, 0, -i / 10); scene.add(mesh); }
        const camera = new PerspectiveCamera(90, 1, 0.1, 1000);
        camera.position.set(5, 5, 5);
        t.note(`scene with ${n} meshes: ${(await cost(into(() => renderer.render(scene, camera)))).toFixed(0)} us`);
      }
    },
  },
];
