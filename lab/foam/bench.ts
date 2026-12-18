/** Numbers instead of impressions: mean radiance over distance, and GPU time of the foam alone. */
import { compileModule, toBinding, type Resource } from '../../src/gpu/kernel.ts';
import type { Profiler } from '../../src/gpu/profiler.ts';
import { makeTexture } from '../../src/gpu/textures.ts';
import type { FoamTextures } from '../../src/render/foam/foamTextures.ts';
import type { Camera } from './main.ts';

interface Change { camera?: Camera; state?: Record<string, number>; offset?: [number, number] }
interface BenchOptions {
  device: GPUDevice;
  profiler: Profiler;
  foam: FoamTextures;
  code: string;
  traceCode: string;
  resources(): Record<string, Resource>;
  apply(size: [number, number], change: Change): void;
  /** Moves the swash on by some seconds. */
  advance(seconds: number): void;
}

const VERTEX = `@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return vec4f(p * 2.0 - 1.0, 0.0, 1.0); }\n`;
const COLOR: GPUTextureFormat = 'rgba16float';
const HIT: GPUTextureFormat = 'rgba32float';

/** Number stored in the 16 bits of a half float. */
function unhalf(h: number): number {
  const e = (h >> 10) & 31, m = h & 1023, s = h & 32768 ? -1 : 1;
  return e === 0 ? s * m * 2 ** -24 : s * (1 + m / 1024) * 2 ** (e - 15);
}

export function createBench(o: BenchOptions) {
  const { device, profiler } = o;

  const pipeline = (label: string, code: string, format: GPUTextureFormat) => {
    const module = compileModule(device, label, VERTEX + code);
    const p = device.createRenderPipeline({ label, layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format }] } });
    const names = [...code.matchAll(/@group\(0\)\s*@binding\((\d+)\)\s*var(?:<[^>]+>)?\s+(\w+)/g)].map((m) => ({ binding: +m[1], name: m[2] }));
    return (enc: GPUCommandEncoder, target: GPUTextureView, res: Record<string, Resource>, timed?: string) => {
      const pass = enc.beginRenderPass({
        label, colorAttachments: [{ view: target, loadOp: 'clear', storeOp: 'store' }], ...(timed ? (profiler.pass(timed) as { timestampWrites?: GPURenderPassTimestampWrites }) : {}),
      });
      pass.setPipeline(p);
      pass.setBindGroup(0, device.createBindGroup({ layout: p.getBindGroupLayout(0), entries: names.map((n) => ({ binding: n.binding, resource: toBinding(res[n.name]) })) }));
      pass.draw(3);
      pass.end();
    };
  };
  const trace = pipeline('bench.trace', o.traceCode, HIT);
  const shade = pipeline('bench.shade', o.code, COLOR);
  const flatLace = makeTexture(device, { label: 'bench.flat', width: 1, format: 'rgba16float' });

  const targets = (w: number, h: number) => ({
    hits: makeTexture(device, { label: 'bench.hits', width: w, height: h, format: HIT, renderable: true }),
    color: makeTexture(device, { label: 'bench.color', width: w, height: h, format: COLOR, renderable: true }),
  });

  /** Mean of a target over all pixels, via its own little reduction on the CPU. */
  async function mean(tex: GPUTexture): Promise<number[]> {
    const row = Math.ceil(tex.width * 8 / 256) * 256;
    const buf = device.createBuffer({ size: row * tex.height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: row }, [tex.width, tex.height]);
    device.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const half = new Uint16Array(buf.getMappedRange());
    const sum = [0, 0, 0, 0];
    for (let y = 0; y < tex.height; y++) for (let x = 0; x < tex.width; x++) for (let c = 0; c < 4; c++) sum[c] += unhalf(half[(y * row) / 2 + x * 4 + c]);
    buf.unmap();
    buf.destroy();
    return sum.map((v) => v / (tex.width * tex.height));
  }

  return {
    /**
     * Mean radiance and coverage of an even density seen from straight above, for several pixel sizes in mm.
     * lace = false holds the thickness constant, so only the small scale is tested.
     */
    async zoom(density: number, pixels: number[], lace = true, samples = 6, weightB = 0): Promise<number[][]> {
      const n = 1024;
      const t = targets(n, n);
      const rows: number[][] = [];
      for (const mm of pixels) {
        // Rise instead of widening the view, so the viewing angle stays the same.
        const height = Math.max(0.6, mm * n / 1000);
        const acc = [0, 0, 0, 0];
        for (let k = 0; k < samples; k++) {
          const camera: Camera = { eye: [0, height, 0], target: [0, 0, 0], up: [0, 0, 1], fov: 2 * Math.atan((mm * n / 2000) / height) * 180 / Math.PI, sun: [24, 215] };
          o.apply([n, n], { camera, state: { chart: 1 + density, debug: 5, weightB }, offset: [k * 7.13 + 1.1, k * 3.71 + 2.2] });
          const enc = device.createCommandEncoder();
          const res = { ...o.resources(), hits: t.hits, ...(lace ? {} : { lace: flatLace }) };
          trace(enc, t.hits.createView(), res);
          shade(enc, t.color.createView(), res);
          device.queue.submit([enc.finish()]);
          (await mean(t.color)).forEach((v, c) => (acc[c] += v / samples));
        }
        rows.push([mm, ...acc.map((v) => +v.toFixed(4))]);
      }
      t.hits.destroy(); t.color.destroy();
      return rows;
    },

    /**
     * One pixel row over time as a PNG data URL, time running downwards. Moving foam draws slanted
     * lines, a popping bubble ends its line, flicker and cross-fades would show as noise or bands.
     */
    async slit(camera: Camera, row: number, seconds: number, fps = 60): Promise<string> {
      const { width, height } = document.querySelector('canvas')!;
      const t = targets(width, height);
      const n = Math.round(seconds * fps);
      const stride = Math.ceil(width * 8 / 256) * 256;
      const buf = device.createBuffer({ size: stride * n, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      for (let i = 0; i < n; i++) {
        o.advance(1 / fps);
        o.apply([width, height], { camera });
        const res = { ...o.resources(), hits: t.hits };
        const enc = device.createCommandEncoder();
        trace(enc, t.hits.createView(), res);
        shade(enc, t.color.createView(), res);
        enc.copyTextureToBuffer({ texture: t.color, origin: [0, row] }, { buffer: buf, offset: stride * i, bytesPerRow: stride }, [width, 1]);
        device.queue.submit([enc.finish()]);
        if (i % 30 === 29) await device.queue.onSubmittedWorkDone();
      }
      await buf.mapAsync(GPUMapMode.READ);
      const half = new Uint16Array(buf.getMappedRange());
      const canvas = Object.assign(document.createElement('canvas'), { width, height: n });
      const ctx = canvas.getContext('2d')!;
      const image = ctx.createImageData(width, n);
      for (let y = 0; y < n; y++) for (let x = 0; x < width; x++) for (let c = 0; c < 4; c++) image.data[(y * width + x) * 4 + c] = c === 3 ? 255 : 255 * unhalf(half[(y * stride) / 2 + x * 4 + c]);
      ctx.putImageData(image, 0, 0);
      buf.unmap();
      buf.destroy();
      t.hits.destroy(); t.color.destroy();
      return canvas.toDataURL('image/png');
    },

    /** GPU milliseconds of the shading pass with and without foam. `density` < 0 keeps the swash, otherwise foam covers everything. */
    async time(camera: Camera, width: number, height: number, density: number, weightB = -1, runs = 120): Promise<{ foam: number; base: number; delta: number }> {
      const t = targets(width, height);
      const out: number[] = [];
      for (const on of [1, 0]) {
        const label = `bench${on}:${Math.random()}`;
        o.apply([width, height], { camera, state: { chart: density < 0 ? 0 : 1 + density, foam: on, debug: 0, weightB } });
        const res = { ...o.resources(), hits: t.hits };
        for (let i = 0; i < runs; i++) {
          const enc = device.createCommandEncoder();
          if (i === 0) trace(enc, t.hits.createView(), res);
          shade(enc, t.color.createView(), res, label);
          const done = profiler.endFrame(enc);
          device.queue.submit([enc.finish()]);
          done?.();
          await device.queue.onSubmittedWorkDone();
        }
        await new Promise((r) => setTimeout(r, 50));
        out.push(profiler.ms.get(label) ?? NaN);
      }
      t.hits.destroy(); t.color.destroy();
      return { foam: +out[0].toFixed(3), base: +out[1].toFixed(3), delta: +(out[0] - out[1]).toFixed(3) };
    },
  };
}
