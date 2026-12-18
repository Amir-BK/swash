/** Draws the sky test scene into an HDR image and develops it. Lab only. */
import { compileModule, toBinding, type Resource } from '../../src/gpu/kernel.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import type { Sky } from '../../src/render/sky/sky.ts';
import library from '../../src/shaders/sky.wgsl?raw';
import displayCode from './display.wgsl?raw';
import sceneCode from './scene.wgsl?raw';

const HDR: GPUTextureFormat = 'rgba16float';
const GLARE_LEVELS = 7;
const RAD = Math.PI / 180;

export interface LabCamera {
  /** Degrees; yaw in the xz plane as in contracts.ts, 270 looks out to sea. */
  yaw: number;
  pitch: number;
  fov: number;
  height: number;
}

export interface LabLook { exposure: number; saturation: number; glare: number; roughness: number; probes: boolean; raw: number; /** Shows the reflection map itself in every direction. */ mirrorOnly: boolean }

export interface Panel { x: number; y: number; width: number; height: number; exposure: number }

type Draw = (encoder: GPUCommandEncoder, target: GPUTextureView, resources: Record<string, Resource>, panel?: Panel, keep?: boolean) => void;

const glareCode = /* wgsl */ `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var wider: texture_2d<f32>;
@group(0) @binding(2) var smp: sampler;
@fragment fn down(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let texel = 1.0 / vec2f(textureDimensions(source));
  let uv = p.xy * 2.0 * texel;
  var c = textureSampleLevel(source, smp, uv, 0.0) * 4.0;
  for (var i = 0; i < 4; i++) { c += textureSampleLevel(source, smp, uv + vec2f(f32(i & 1), f32(i >> 1u)) * 2.0 * texel - texel, 0.0); }
  return c / 8.0;
}
@fragment fn up(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let uv = p.xy / vec2f(textureDimensions(source));
  let texel = 1.0 / vec2f(textureDimensions(wider));
  // Wide round kernel: the coarse levels must not show their texels.
  var c = textureSampleLevel(wider, smp, uv, 0.0) * 4.0;
  var total = 4.0;
  for (var i = 0.0; i < 24.0; i += 1.0) {
    let r = sqrt((i + 0.5) / 24.0);
    let w = exp(-2.2 * r * r) * 4.0;
    c += w * textureSampleLevel(wider, smp, uv + vec2f(cos(i * 2.39996), sin(i * 2.39996)) * r * 2.6 * texel, 0.0);
    total += w;
  }
  return mix(textureSampleLevel(source, smp, uv, 0.0), c / total, 0.74);
}`;

export class LabRenderer {
  readonly camera: LabCamera = { yaw: 270, pitch: 3, fov: 55, height: 1.7 };
  readonly look: LabLook = { exposure: 0, saturation: 1.1, glare: 0.05, roughness: 0, probes: true, raw: 0, mirrorOnly: false };
  readonly image: GPUTexture;
  private readonly glareDown: GPUTextureView[] = [];
  private readonly glareUp: GPUTextureView[] = [];
  private readonly views: UniformStruct<any>[] = [];
  private readonly display;
  private readonly sampler: GPUSampler;
  private readonly scene: Draw;
  private readonly down: Draw;
  private readonly up: Draw;
  private readonly develop: Draw;
  private readonly width: number;
  private readonly height: number;

  constructor(private readonly device: GPUDevice, canvas: HTMLCanvasElement, format: GPUTextureFormat) {
    this.width = canvas.width;
    this.height = canvas.height;
    const target = (label: string, w: number, h: number): GPUTexture =>
      device.createTexture({ label, size: [Math.max(w, 1), Math.max(h, 1)], format: HDR, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
    this.image = target('lab.image', this.width, this.height);
    for (let i = 0; i < GLARE_LEVELS; i++) {
      this.glareDown.push(target('lab.down', this.width >> (i + 1), this.height >> (i + 1)).createView());
      this.glareUp.push(target('lab.up', this.width >> (i + 1), this.height >> (i + 1)).createView());
    }
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.display = new UniformStruct(device, 'LabDisplay', { exposure: 'f32', saturation: 'f32', glare: 'f32', raw: 'f32', columns: 'f32', rows: 'f32', panelExposure: 'array<vec4f,32>' });
    this.scene = this.pass('lab.scene', `${this.viewStruct(0).wgsl}${library}\n${sceneCode}`, HDR);
    this.down = this.pass('lab.down', glareCode, HDR, 'down');
    this.up = this.pass('lab.up', glareCode, HDR, 'up');
    this.develop = this.pass('lab.display', `${this.display.wgsl}${displayCode}`, format);
  }

  private viewStruct(index: number): UniformStruct<any> {
    return (this.views[index] ??= new UniformStruct(this.device, 'LabView', {
      forward: 'vec4f', right: 'vec4f', up: 'vec4f', probes: 'vec4f', invSize: 'vec2f', origin: 'vec2f',
      tanHalf: 'f32', aspect: 'f32', eyeHeight: 'f32', pixelAngle: 'f32', roughness: 'f32', mirrorOnly: 'f32',
    }));
  }

  /** Renders the scene once per panel. `index` selects the uniform buffer, so several panels fit into one frame. */
  drawScene(encoder: GPUCommandEncoder, sky: Sky, panel?: Panel, index = 0): void {
    const { camera, look } = this;
    const p = panel ?? { x: 0, y: 0, width: this.width, height: this.height, exposure: 0 };
    const yaw = camera.yaw * RAD;
    const pitch = camera.pitch * RAD;
    const forward = [Math.cos(pitch) * Math.cos(yaw), Math.sin(pitch), Math.cos(pitch) * Math.sin(yaw)];
    const right = [-Math.sin(yaw), 0, Math.cos(yaw)];
    const up = [right[1] * forward[2] - right[2] * forward[1], right[2] * forward[0] - right[0] * forward[2], right[0] * forward[1] - right[1] * forward[0]];
    const tanHalf = Math.tan((camera.fov / 2) * RAD);
    const radius = look.probes ? 0.42 : 0;
    const distance = 4.4;
    const view = this.viewStruct(index).set({
      forward: [...forward, 0], right: [...right, 0], up: [...up, 0],
      probes: [Math.cos(yaw) * distance, 0.62, Math.sin(yaw) * distance, radius],
      invSize: [1 / p.width, 1 / p.height], origin: [p.x, p.y], tanHalf, aspect: p.width / p.height, eyeHeight: camera.height,
      pixelAngle: (2 * tanHalf) / p.height, roughness: look.roughness, mirrorOnly: look.mirrorOnly ? 1 : 0,
    }).flush();
    this.scene(encoder, this.image.createView(), {
      V: view, view: sky.view, reflection: sky.reflection, data: sky.parameters, cirrus: sky.cirrus, smp: sky.sampler, cirrusSmp: sky.cirrusSampler, ambient: sky.ambient.buffer,
    }, p, index > 0);
  }

  developImage(encoder: GPUCommandEncoder, target: GPUTextureView, exposure: number, panels: Panel[] = [], columns = panels.length): void {
    const { look, display, sampler: smp } = this;
    const level = this.image.createView();
    this.glareDown.forEach((to, i) => this.down(encoder, to, { source: i ? this.glareDown[i - 1] : level, smp }));
    for (let i = GLARE_LEVELS - 1; i >= 0; i--) this.up(encoder, this.glareUp[i], { source: this.glareDown[i], wider: i === GLARE_LEVELS - 1 ? this.glareDown[i] : this.glareUp[i + 1], smp });
    const table = new Float32Array(128);
    panels.forEach((p, i) => { table[i * 4] = p.exposure; });
    display.set({ exposure, saturation: look.saturation, glare: panels.length ? 0 : look.glare, raw: look.raw, columns, rows: columns ? panels.length / columns : 0, panelExposure: table }).flush();
    this.develop(encoder, target, { image: this.image, glare: this.glareUp[0], smp, D: display });
  }

  private pass(label: string, code: string, format: GPUTextureFormat, entry = 'fs'): Draw {
    const { device } = this;
    const vs = '@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return vec4f(p * 2.0 - 1.0, 0.0, 1.0); }\n';
    const module = compileModule(device, label, vs + code);
    const pipeline = device.createRenderPipeline({ label, layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: entry, targets: [{ format }] } });
    const body = entry === 'fs' ? code : code.slice(code.indexOf(`fn ${entry}(`)).split('@fragment')[0];
    const names = [...code.matchAll(/@group\(0\)\s*@binding\((\d+)\)\s*var(?:<[^>]+>)?\s+(\w+)/g)].map((m) => ({ binding: +m[1], name: m[2] }))
      .filter((n) => new RegExp(`\\b${n.name}\\b`).test(body));
    return (encoder, target, resources, panel, keep = false) => {
      const pass = encoder.beginRenderPass({ label, colorAttachments: [{ view: target, loadOp: keep ? 'load' : 'clear', storeOp: 'store' }] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: names.map((n) => ({ binding: n.binding, resource: toBinding(resources[n.name]) })) }));
      if (panel) {
        pass.setViewport(panel.x, panel.y, panel.width, panel.height, 0, 1);
        pass.setScissorRect(panel.x, panel.y, panel.width, panel.height);
      }
      pass.draw(3);
      pass.end();
    };
  }
}
