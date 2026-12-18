/**
 * Stage for the UI lab: a WebGPU canvas that shows a picture of the app (docs/images/swash.jpg),
 * optionally graded down to a moonlit night, drifting slowly while it plays, and measures the
 * mean brightness behind the panel the way the app does it.
 */
import type { Lab } from '../harness.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { Readback } from '../../src/gpu/readback.ts';

export interface Backdrop {
  /** 0 = as rendered, 1 = moonlit night. */
  night?: number;
  /** Enlarges the picture and moves this point of it (0..1) behind the panel. */
  focus?: { x: number; y: number; zoom: number };
  /** Flat grey instead of the picture, 0..1 display value. */
  flat?: number;
}

/** Parts of the picture that are hard on a glass panel in the top right corner. */
export const BACKDROPS = {
  shore: {},
  /** Foam on the swash right behind the panel. */
  foam: { focus: { x: 0.55, y: 0.76, zoom: 1.9 } },
  foamEdge: { focus: { x: 0.45, y: 0.62, zoom: 1.4 } },
  /** Sunlit granite. */
  rock: { focus: { x: 0.7, y: 0.46, zoom: 1.35 } },
  /** Dark stones against the water. */
  rockEdge: { focus: { x: 0.15, y: 0.47, zoom: 1 } },
  shadow: { focus: { x: 0.93, y: 0.47, zoom: 1 } },
  sand: { focus: { x: 0.92, y: 0.78, zoom: 1 } },
  /** The brightest sky, at the horizon. */
  sun: { focus: { x: 0.5, y: 0.3, zoom: 1 } },
  lagoon: { focus: { x: 0.35, y: 0.45, zoom: 1.2 } },
  deep: { focus: { x: 0.5, y: 0.37, zoom: 1.2 } },
  night: { night: 1 },
  nightFoam: { night: 1, focus: { x: 0.55, y: 0.76, zoom: 1.9 } },
  nightRock: { night: 1, focus: { x: 0.7, y: 0.46, zoom: 1.35 } },
  white: { flat: 1 },
  black: { flat: 0 },
  grey: { flat: 0.5 },
} satisfies Record<string, Backdrop>;

export type BackdropName = keyof typeof BACKDROPS;

const PROBE = 32;

export class Stage {
  /** Mean display brightness of the right third of the picture, 0..1. */
  luminance = 0.5;
  playing = false;
  /** Redraw every frame even when the picture stands still, for timing. */
  animate = false;
  /** Extra texture reads per pixel: makes the canvas GPU bound, so added GPU cost shows up in the frame interval. */
  ballast = 0;
  current: Backdrop = BACKDROPS.shore;
  private readonly uniforms;
  private readonly probe: GPUTexture;
  private readonly probeBuffer: GPUBuffer;
  private readonly readback: Readback;
  private texture: GPUTexture | null = null;
  private readonly sampler: GPUSampler;
  private readonly draw;
  private readonly drawProbe;
  private frame = 0;

  constructor(private readonly lab: Lab, private readonly source: string) {
    const { device } = lab;
    this.uniforms = new UniformStruct(device, 'Stage', { size: 'vec2f', source: 'vec2f', night: 'f32', flat_: 'f32', time: 'f32', window: 'f32', load: 'f32', focus: 'vec3f', drift: 'vec2f' });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const code = /* wgsl */ `${this.uniforms.wgsl}
@group(0) @binding(0) var<uniform> U: Stage;
@group(0) @binding(1) var picture: texture_2d<f32>;
@group(0) @binding(2) var smp: sampler;
fn stage_picture(uv: vec2f) -> vec3f {
  // Cover the canvas without distorting the picture.
  let a = (U.size.x / U.size.y) / (U.source.x / U.source.y);
  let s = select(vec2f(a, 1.0), vec2f(1.0, 1.0 / a), a > 1.0);
  // The panel sits around (0.91, 0.2) of the picture.
  // Slightly enlarged, so that the drift while playing never shows the edge.
  let at = select(0.5 + (uv - 0.5) * s * 0.97, U.focus.xy + (uv - vec2f(0.91, 0.2)) * s / U.focus.z, U.focus.z > 0.0) + U.drift;
  var c = textureSampleLevel(picture, smp, 1.0 - abs(1.0 - abs(at)), 0.0).rgb;
  if (U.night > 0.0) {
    let l = pow(c, vec3f(2.2));
    let y = dot(l, vec3f(0.2126, 0.7152, 0.0722));
    let moon = mix(vec3f(y), l, 0.35) * vec3f(0.42, 0.74, 1.35) * 0.075 + y * y * vec3f(0.11, 0.14, 0.2);
    c = mix(c, pow(moon, vec3f(1.0 / 2.2)), U.night);
  }
  if (U.flat_ >= 0.0) { c = vec3f(U.flat_); }
  return c;
}`;
    this.draw = lab.fullscreen('stage', `${code}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  // One barely visible moving pixel row keeps every frame different while timing.
  let tick = select(0.0, 0.02, p.y < 1.0 && fract(p.x / 64.0 - U.time) < 0.5);
  var busy = vec3f(0.0);
  for (var i = 0.0; i < U.load; i += 1.0) { busy += textureSampleLevel(picture, smp, fract(p.xy / U.size + busy.xy * 0.01 + i * 0.137), 0.0).rgb; }
  return vec4f(stage_picture(p.xy / U.size) + tick + busy * 1e-7, 1.0);
}`);
    this.drawProbe = lab.fullscreen('stage.probe', `${code}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let uv = p.xy / ${PROBE}.0;
  let c = stage_picture(vec2f(1.0 - U.window * (1.0 - uv.x), uv.y));
  return vec4f(vec3f(dot(c, vec3f(0.2126, 0.7152, 0.0722))), 1.0);
}`, 'rgba8unorm');
    this.probe = device.createTexture({ label: 'stage.probe', size: [PROBE, PROBE], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    this.probeBuffer = device.createBuffer({ label: 'stage.probe', size: 256 * PROBE, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    this.readback = new Readback(device, 256 * PROBE, 'stage.probe');
  }

  async load(): Promise<void> {
    if (this.texture) return;
    const response = await fetch(this.source);
    if (!response.ok) throw new Error(`stage picture: ${response.status} ${this.source}`);
    const picture = await createImageBitmap(await response.blob());
    const { width: w, height: h } = picture;
    this.texture = this.lab.device.createTexture({ label: 'stage.picture', size: [w, h], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    this.lab.device.queue.copyExternalImageToTexture({ source: picture }, { texture: this.texture }, [w, h]);
  }

  /** Jump to a backdrop, shown still until `play()`. */
  async show(backdrop: Backdrop): Promise<void> {
    this.playing = false;
    this.current = backdrop;
    for (let i = 0; i < 3; i++) { this.render(); await this.lab.device.queue.onSubmittedWorkDone(); }
    await new Promise((r) => setTimeout(r, 30));
    this.render();
  }

  /** Lets the picture drift slowly, so the glass has something moving behind it. */
  async play(): Promise<void> {
    this.playing = true;
  }

  /** One frame of the animation loop. */
  tick(): void {
    if (this.playing || this.animate) this.render();
  }

  fit(): void {
    const { canvas } = this.lab;
    canvas.width = Math.round(innerWidth * devicePixelRatio);
    canvas.height = Math.round(innerHeight * devicePixelRatio);
    this.render();
  }

  render(): void {
    if (!this.texture) return;
    const { device, canvas, context } = this.lab;
    this.uniforms.set({
      size: [canvas.width, canvas.height], source: [this.texture.width, this.texture.height], night: this.current.night ?? 0,
      focus: this.current.focus ? [this.current.focus.x, this.current.focus.y, this.current.focus.zoom] : [0, 0, 0], flat_: this.current.flat ?? -1, time: performance.now() / 1000, window: 0.34, load: this.ballast,
      drift: this.playing ? [Math.sin(performance.now() / 5000) * 0.012, Math.sin(performance.now() / 7300) * 0.006] : [0, 0],
    }).flush();
    const resources = { U: this.uniforms, picture: this.texture, smp: this.sampler };
    const enc = device.createCommandEncoder();
    this.draw(enc, context.getCurrentTexture().createView(), resources);
    let finish: (() => void) | null = null;
    // Six times a second is what the app does as well.
    if (this.frame++ % 10 < 1 || !this.playing) {
      this.drawProbe(enc, this.probe.createView(), resources);
      enc.copyTextureToBuffer({ texture: this.probe }, { buffer: this.probeBuffer, bytesPerRow: 256 }, [PROBE, PROBE]);
      finish = this.readback.copy(enc, this.probeBuffer, this.frame);
    }
    device.queue.submit([enc.finish()]);
    finish?.();
    if (this.readback.latest) {
      const px = new Uint8Array(this.readback.latest);
      let sum = 0;
      for (let y = 0; y < PROBE; y++) for (let x = 0; x < PROBE; x++) sum += px[y * 256 + x * 4];
      this.luminance = sum / (255 * PROBE * PROBE);
    }
  }
}
