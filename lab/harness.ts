/**
 * Shared harness for lab pages: raw WebGPU canvas, fullscreen WGSL pass, ready flag.
 * Lab pages exist to develop one module in isolation and to take automated shots.
 */
import { createGpu, type Gpu } from '../src/gpu/device.ts';
import { compileModule, toBinding, type Resource } from '../src/gpu/kernel.ts';

declare global {
  interface Window { __ready?: boolean; lab?: any }
}

export interface Lab extends Gpu {
  canvas: HTMLCanvasElement;
  context: GPUCanvasContext;
  format: GPUTextureFormat;
  /**
   * Fullscreen fragment pass. `code` must contain `@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f`
   * and declare its own @group(0) bindings; bind them by name.
   */
  fullscreen(label: string, code: string, format?: GPUTextureFormat): (enc: GPUCommandEncoder, target: GPUTextureView, res: Record<string, Resource>) => void;
  /** Signal the shot tool that the page has settled. */
  ready(api?: Record<string, unknown>): void;
}

export async function createLab(): Promise<Lab> {
  document.documentElement.style.cssText = 'background:#000;height:100%';
  document.body.style.cssText = 'margin:0;overflow:hidden;height:100%';
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'width:100vw;height:100vh;display:block';
  document.body.append(canvas);
  canvas.width = Math.round(innerWidth * devicePixelRatio);
  canvas.height = Math.round(innerHeight * devicePixelRatio);
  const gpu = await createGpu();
  gpu.device.addEventListener('uncapturederror', (e) => console.error('[gpu]', (e as GPUUncapturedErrorEvent).error.message));
  const context = canvas.getContext('webgpu')!;
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device: gpu.device, format, alphaMode: 'opaque' });

  const fullscreen: Lab['fullscreen'] = (label, code, fmt = format) => {
    const vs = `@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return vec4f(p * 2.0 - 1.0, 0.0, 1.0); }\n`;
    const module = compileModule(gpu.device, label, vs + code);
    const pipeline = gpu.device.createRenderPipeline({
      label, layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: fmt }] },
    });
    const names = [...code.matchAll(/@group\(0\)\s*@binding\((\d+)\)\s*var(?:<[^>]+>)?\s+(\w+)/g)].map((m) => ({ binding: +m[1], name: m[2] }));
    return (enc, target, res) => {
      const pass = enc.beginRenderPass({ label, colorAttachments: [{ view: target, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
      pass.setPipeline(pipeline);
      if (names.length) {
        pass.setBindGroup(0, gpu.device.createBindGroup({
          label, layout: pipeline.getBindGroupLayout(0),
          entries: names.map((n) => ({ binding: n.binding, resource: toBinding(res[n.name]) })),
        }));
      }
      pass.draw(3);
      pass.end();
    };
  };
  return { ...gpu, canvas, context, format, fullscreen, ready(api) { window.lab = api; window.__ready = true; } };
}
