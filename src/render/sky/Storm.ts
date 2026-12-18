/**
 * Real storms: overcast/rain/wetness state easing, organic gusts, volumetric GPU rain streaks,
 * procedural 3D forked lightning bolts, live flash illumination, and speed-of-sound delayed thunder.
 */
import type { Matrix4, Vector3 } from 'three/webgpu';
import { compileModule, renderPipeline, type Resource } from '../../gpu/kernel.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { WEATHER_PROFILES } from './formations.ts';
import stormCode from './storm.wgsl?raw';

const MAX_SEGS = 256;
const MAX_RAIN = 6400;
const SPEED_OF_SOUND = 343;

export interface ThunderCue {
  position: { x: number; y: number; z: number };
  distance: number;
  energy: number;
}

export interface StormTargets {
  color: GPUTexture;
  motion: GPUTexture;
  depthScene: GPUTexture;
  depthWater: GPUTexture;
  sceneOffset: [number, number];
}

export interface StormLight {
  ambient: readonly [number, number, number];
  sunLight: readonly [number, number, number];
  seaLevel: number;
}

interface PendingThunder {
  due: number;
  cue: ThunderCue;
}

interface BoltStroke {
  offset: number;
  peak: number;
  decay: number;
}

export class Storm {
  /** Eased weather factors 0..1. */
  overcast = 0;
  rain = 0;
  wetness = 0;
  /** Extra gust pulse 0..1 for wind audio and rain slant. */
  gust = 0;
  /** Eased dynamic sea roughness 0..1 and weather wind/swell floors. */
  sea = 0;
  windFloor = 0;
  swellFloor = 0;
  /** Scene directional+ambient lightning illuminance in Swash units (10 klx). */
  flashLux = 0;
  /** Sky thunderhead glow strength during a flash. */
  flashSkyGlow = 0;
  /** Unit vector pointing toward the active (or most recent) bolt. */
  readonly boltDir: [number, number, number] = [0.4, 0.35, -0.85];

  private weatherName = 'towers';
  private time = 0;
  private nextStrike = 4.5;
  private strikeAge = 99;
  private strikeDuration = 0;
  private strikeDist = 800;
  private strikeCloudToGround = true;
  private boltIntensity = 0;
  private segCount = 0;
  private strokes: BoltStroke[] = [];
  private readonly pendingThunder: PendingThunder[] = [];
  private readonly segData = new Float32Array(MAX_SEGS * 8);
  private readonly segBuffer: GPUBuffer;
  private readonly params: UniformStruct<any>;
  private readonly boltPipeline: () => GPURenderPipeline;
  private readonly rainPipeline: () => GPURenderPipeline;
  private readonly groups = new Map<string, GPUBindGroup>();
  private readonly views = new WeakMap<GPUTexture, GPUTextureView>();
  private readonly ids = new WeakMap<object, number>();
  private nextId = 1;
  private windX = 0;
  private windZ = 0;
  private readonly rainColor: [number, number, number] = [0.1, 0.1, 0.1];

  constructor(private readonly device: GPUDevice) {
    this.params = new UniformStruct(device, 'StormParams', {
      viewProj: 'mat4x4f',
      eye: 'vec3f',
      time: 'f32',
      rainColor: 'vec3f',
      rain: 'f32',
      wind: 'vec2f',
      sceneOffset: 'vec2f',
      boltIntensity: 'f32',
      pixelAngle: 'f32',
      seaLevel: 'f32',
      pad: 'f32',
    });
    this.segBuffer = device.createBuffer({
      label: 'storm.segs',
      size: this.segData.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const module = compileModule(device, 'storm', this.params.wgsl + stormCode);
    const additive: GPUBlendState = {
      color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
    };
    const rainBlend: GPUBlendState = {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    };
    const motionBlend: GPUBlendState = {
      color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
    };
    this.boltPipeline = renderPipeline(device, {
      label: 'storm.bolt',
      layout: 'auto',
      vertex: { module, entryPoint: 'bolt_vs' },
      fragment: {
        module,
        entryPoint: 'bolt_fs',
        targets: [
          { format: 'rgba16float', writeMask: GPUColorWrite.RED | GPUColorWrite.GREEN | GPUColorWrite.BLUE, blend: additive },
          { format: 'rgba16float', writeMask: GPUColorWrite.ALPHA, blend: motionBlend },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    this.rainPipeline = renderPipeline(device, {
      label: 'storm.rain',
      layout: 'auto',
      vertex: { module, entryPoint: 'rain_vs' },
      fragment: {
        module,
        entryPoint: 'rain_fs',
        targets: [
          { format: 'rgba16float', writeMask: GPUColorWrite.RED | GPUColorWrite.GREEN | GPUColorWrite.BLUE, blend: rainBlend },
          { format: 'rgba16float', writeMask: GPUColorWrite.ALPHA, blend: motionBlend },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
  }

  /** True when either rain or a lightning bolt needs to be drawn. */
  get active(): boolean {
    return this.rain > 0.005 || (this.boltIntensity > 0.002 && this.segCount > 0 && this.strikeCloudToGround);
  }

  setWeather(name: string): void {
    if (name === this.weatherName) return;
    this.weatherName = name;
    const p = WEATHER_PROFILES[name] ?? WEATHER_PROFILES.clear;
    if (p.lightningRate > 0) {
      this.nextStrike = Math.min(this.nextStrike, 1.2 + Math.random() * 2.8);
    }
  }

  /** Immediately snaps eased weather and storm-sea state to the active profile (used on load). */
  snap(): void {
    const p = WEATHER_PROFILES[this.weatherName] ?? WEATHER_PROFILES.clear;
    this.overcast = p.overcast;
    this.rain = p.rain;
    this.wetness = p.rain > 0.05 ? Math.min(1, p.rain * 1.15) : 0;
    this.gust = p.gust * 0.7;
    this.sea = p.sea;
    this.windFloor = p.windFloor;
    this.swellFloor = p.swellFloor;
  }

  /**
   * Triggers a lightning strike immediately (optional azimuth in degrees and distance in metres).
   * When `forward` is given and `azimuthDeg` is omitted, `inView` locks the strike into the camera frustum.
   * Returns the queued thunder delay in seconds.
   */
  strike(
    eye: { x: number; y: number; z: number } = { x: 0, y: 2, z: 0 },
    azimuthDeg?: number,
    distanceM?: number,
    forward?: { x: number; y: number; z: number },
    inView = false,
  ): number {
    let azRad: number;
    if (azimuthDeg !== undefined) {
      azRad = (azimuthDeg * Math.PI) / 180;
    } else if (forward && (inView || Math.random() < 0.7)) {
      const lookAz = Math.atan2(forward.x, forward.z);
      const spreadDeg = inView ? 26 : 65;
      azRad = lookAz + ((Math.random() * 2 - 1) * spreadDeg * Math.PI) / 180;
    } else if (forward) {
      azRad = Math.random() * Math.PI * 2;
    } else {
      // Default strikes lie over the sea / storm front (-Z with spread toward +X).
      azRad = Math.PI + (Math.random() - 0.35) * 1.9;
    }
    const dist = distanceM !== undefined
      ? Math.max(180, distanceM)
      : inView
        ? 320 + Math.random() * 980
        : 260 + Math.random() * 1900;
    const sx = eye.x + Math.sin(azRad) * dist;
    const sz = eye.z + Math.cos(azRad) * dist;
    const topY = 580 + Math.random() * 520;
    this.strikeCloudToGround = azimuthDeg !== undefined || inView ? true : Math.random() < 0.7;
    const botY = this.strikeCloudToGround ? -2 : 220 + Math.random() * 240;

    // Direction toward the glowing upper-middle part of the channel.
    const midY = 0.55 * topY + 0.45 * Math.max(botY, 0);
    const dx = sx - eye.x;
    const dy = midY - eye.y;
    const dz = sz - eye.z;
    const dl = Math.hypot(dx, dy, dz) || 1;
    this.boltDir[0] = dx / dl;
    this.boltDir[1] = dy / dl;
    this.boltDir[2] = dz / dl;
    this.strikeDist = dist;

    // Build realistic multi-stroke return sequence (2..4 flashes over ~0.2..0.42 s).
    const count = 2 + Math.floor(Math.random() * 3);
    this.strokes = [];
    let t = 0;
    for (let i = 0; i < count; i++) {
      const peak = i === 0 ? 1.0 : 0.45 + Math.random() * 0.55;
      const decay = 0.032 + Math.random() * 0.048;
      this.strokes.push({ offset: t, peak, decay });
      t += 0.045 + Math.random() * 0.095;
    }
    this.strikeAge = 0;
    this.strikeDuration = t + 0.28;

    // Generate procedural 3D forked channel.
    this.segCount = 0;
    const topX = sx + (Math.random() - 0.5) * dist * 0.14;
    const topZ = sz + (Math.random() - 0.5) * dist * 0.14;
    this.buildBranch(topX, topY, topZ, sx, botY, sz, 1.35 + dist * 0.0012, 1.0, 0, Math.min(240, 60 + dist * 0.12));
    if (this.segCount > 0) {
      this.device.queue.writeBuffer(this.segBuffer, 0, this.segData, 0, this.segCount * 8);
    }

    // Schedule delayed thunder according to the speed of sound (clamped so it always feels responsive).
    const delay = Math.min(5.5, Math.max(0.35, dist / SPEED_OF_SOUND));
    const energy = Math.min(1, Math.max(0.28, 1.18 - dist / 2400));
    this.pendingThunder.push({
      due: this.time + delay,
      cue: { position: { x: sx, y: Math.max(20, midY * 0.25), z: sz }, distance: dist, energy },
    });
    return delay;
  }

  private pushSeg(ax: number, ay: number, az: number, bx: number, by: number, bz: number, width: number, energy: number): void {
    if (this.segCount >= MAX_SEGS) return;
    const o = this.segCount++ * 8;
    const d = this.segData;
    d[o] = ax; d[o + 1] = ay; d[o + 2] = az; d[o + 3] = width;
    d[o + 4] = bx; d[o + 5] = by; d[o + 6] = bz; d[o + 7] = energy;
  }

  private buildBranch(
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    width: number, energy: number, depth: number, jag: number,
  ): void {
    const steps = depth === 0 ? 5 : 3;
    let pts: [number, number, number][] = [[x0, y0, z0], [x1, y1, z1]];
    let spread = jag;
    for (let s = 0; s < steps; s++) {
      const next: [number, number, number][] = [pts[0]];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const mx = 0.5 * (a[0] + b[0]) + (Math.random() - 0.5) * spread;
        const my = 0.5 * (a[1] + b[1]) + (Math.random() - 0.5) * spread * 0.18;
        const mz = 0.5 * (a[2] + b[2]) + (Math.random() - 0.5) * spread;
        next.push([mx, my, mz], b);
      }
      pts = next;
      spread *= 0.52;
    }

    const forkChance = depth === 0 ? 0.18 : depth === 1 ? 0.12 : 0;
    for (let i = 0; i < pts.length - 1; i++) {
      if (this.segCount >= MAX_SEGS) break;
      const a = pts[i];
      const b = pts[i + 1];
      const taper = depth === 0 ? 1 : Math.max(0.25, 1 - i / pts.length);
      this.pushSeg(a[0], a[1], a[2], b[0], b[1], b[2], width * taper, energy * taper);
      if (forkChance > 0 && i > 2 && i < pts.length - 4 && Math.random() < forkChance) {
        const drop = (a[1] - Math.max(y1, 0)) * (0.28 + Math.random() * 0.35);
        const side = (Math.random() - 0.5) * (depth === 0 ? 220 : 90);
        const fwd = (Math.random() - 0.5) * (depth === 0 ? 220 : 90);
        this.buildBranch(a[0], a[1], a[2], a[0] + side, Math.max(0, a[1] - drop), a[2] + fwd, width * 0.52, energy * 0.52, depth + 1, jag * 0.55);
      }
    }
  }

  /** Steps weather easing, gusts, lightning scheduler, and delayed thunder queue. */
  update(
    dt: number,
    eye: { x: number; y: number; z: number },
    wind: readonly [number, number],
    skyBrightness: number,
    onThunder?: (cue: ThunderCue) => void,
    forward?: { x: number; y: number; z: number },
  ): void {
    this.windX = wind[0];
    this.windZ = wind[1];
    if (dt <= 0) return;
    this.time += dt;

    const p = WEATHER_PROFILES[this.weatherName] ?? WEATHER_PROFILES.clear;
    const easeOvercast = 1 - Math.exp(-dt / 4.0);
    const easeRain = 1 - Math.exp(-dt / (p.rain > this.rain ? 3.5 : 5.0));
    const easeWet = 1 - Math.exp(-dt / (p.rain > 0.05 ? 12.0 : 45.0));
    const easeSea = 1 - Math.exp(-dt / 3.5);
    const easeSwell = 1 - Math.exp(-dt / 4.5);
    this.overcast += (p.overcast - this.overcast) * easeOvercast;
    this.rain += (p.rain - this.rain) * easeRain;
    this.wetness += ((p.rain > 0.05 ? Math.min(1, p.rain * 1.15) : 0) - this.wetness) * easeWet;
    this.sea += (p.sea - this.sea) * easeSea;
    this.windFloor += (p.windFloor - this.windFloor) * easeSea;
    this.swellFloor += (p.swellFloor - this.swellFloor) * easeSwell;

    // Smooth organic gusts pulsing during squalls and storms.
    const pulse = 0.5 + 0.3 * Math.sin(this.time * 0.27) + 0.2 * Math.sin(this.time * 0.63 + 1.4);
    const gustGoal = p.gust * (0.45 + 0.55 * pulse);
    this.gust += (gustGoal - this.gust) * (1 - Math.exp(-dt / 2.5));

    // Lightning scheduling.
    if (p.lightningRate > 0) {
      this.nextStrike -= dt;
      if (this.nextStrike <= 0) {
        this.strike(eye, undefined, undefined, forward, false);
        const avg = 1 / p.lightningRate;
        this.nextStrike = avg * (0.45 + Math.random() * 1.15);
      }
    }

    // Evaluate multi-stroke flash envelope.
    let env = 0;
    if (this.strikeAge < this.strikeDuration) {
      this.strikeAge += dt;
      for (let i = 0; i < this.strokes.length; i++) {
        const s = this.strokes[i];
        const age = this.strikeAge - s.offset;
        if (age < 0) continue;
        const rise = age < 0.012 ? age / 0.012 : 1;
        env += rise * s.peak * Math.exp(-age / s.decay);
      }
      env = Math.min(1.35, env);
    }
    const distScale = Math.min(1.2, Math.max(0.28, 1.15 - this.strikeDist / 2600));
    const brightScale = 0.035 + 0.55 * Math.pow(Math.max(skyBrightness, 0.002), 0.65);
    this.flashLux = env * distScale * brightScale * 1.45;
    this.flashSkyGlow = env * (0.55 + 0.45 * distScale) * brightScale * 7.5;
    this.boltIntensity = env * (0.9 + 0.55 * distScale) * (0.8 + brightScale * 18.0);

    // Fire due thunder events.
    if (onThunder && this.pendingThunder.length > 0) {
      for (let i = this.pendingThunder.length - 1; i >= 0; i--) {
        if (this.pendingThunder[i].due <= this.time) {
          const cue = this.pendingThunder[i].cue;
          this.pendingThunder.splice(i, 1);
          onThunder(cue);
        }
      }
    }
  }

  /** Renders lightning bolt (if visible) and 3D rain streaks onto `targets.color`. */
  draw(
    encoder: GPUCommandEncoder,
    targets: StormTargets,
    viewProj: Matrix4,
    eye: Vector3,
    fovDeg: number,
    light: StormLight,
    underwaterAmount: number,
    profiler?: Profiler,
  ): void {
    const drawBolt = this.boltIntensity > 0.002 && this.segCount > 0 && this.strikeCloudToGround;
    const drawRain = this.rain > 0.005 && underwaterAmount < 0.98;
    if (!drawBolt && !drawRain) return;

    const pixelAngle = (2 * Math.tan((fovDeg * Math.PI) / 360)) / Math.max(1, targets.color.height);
    // Tint rain streaks by ambient + dimmed sun + lightning flash so sheets of rain glow silver in a bolt.
    const rc = this.rainColor;
    const amb = light.ambient;
    const sun = light.sunLight;
    const flash = this.flashLux * 1.8;
    rc[0] = amb[0] * 0.45 + sun[0] * 0.14 + flash * 0.78;
    rc[1] = amb[1] * 0.48 + sun[1] * 0.14 + flash * 0.88;
    rc[2] = amb[2] * 0.54 + sun[2] * 0.15 + flash * 1.05;

    const windBoost = 1 + 0.45 * this.gust;
    this.params.set({
      viewProj,
      eye,
      time: this.time % 3600,
      rainColor: rc,
      rain: this.rain,
      wind: [this.windX * windBoost, this.windZ * windBoost],
      sceneOffset: targets.sceneOffset,
      boltIntensity: this.boltIntensity,
      pixelAngle,
      seaLevel: light.seaLevel,
      pad: 0,
    }).flush();

    const pass = encoder.beginRenderPass({
      label: 'storm',
      ...(profiler?.pass('storm') as object),
      colorAttachments: [
        { view: this.viewOf(targets.color), loadOp: 'load', storeOp: 'store' },
        { view: this.viewOf(targets.motion), loadOp: 'load', storeOp: 'store' },
      ],
    });
    if (drawBolt) {
      const p = this.boltPipeline();
      pass.setPipeline(p);
      pass.setBindGroup(0, this.bind('bolt', p, [targets.depthScene, targets.depthWater, this.segBuffer]));
      pass.draw(6, this.segCount);
    }
    if (drawRain) {
      const p = this.rainPipeline();
      pass.setPipeline(p);
      pass.setBindGroup(0, this.bind('rain', p, [targets.depthScene, targets.depthWater]));
      const drops = Math.max(120, Math.round(this.rain * MAX_RAIN));
      pass.draw(6, drops);
    }
    pass.end();
  }

  private idOf(o: object): number {
    let i = this.ids.get(o);
    if (!i) this.ids.set(o, (i = this.nextId++));
    return i;
  }

  private viewOf(t: GPUTexture): GPUTextureView {
    let v = this.views.get(t);
    if (!v) this.views.set(t, (v = t.createView()));
    return v;
  }

  private bind(name: string, pipeline: GPURenderPipeline, resources: readonly Resource[]): GPUBindGroup {
    let key = name;
    for (let i = 0; i < resources.length; i++) key += '.' + this.idOf(resources[i]);
    let g = this.groups.get(key);
    if (!g) {
      if (this.groups.size > 32) this.groups.clear();
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: this.params.buffer } },
        { binding: 1, resource: this.viewOf(resources[0] as GPUTexture) },
        { binding: 2, resource: this.viewOf(resources[1] as GPUTexture) },
      ];
      if (resources.length > 2) entries.push({ binding: 3, resource: { buffer: resources[2] as GPUBuffer } });
      g = this.device.createBindGroup({ label: `storm.${name}`, layout: pipeline.getBindGroupLayout(0), entries });
      this.groups.set(key, g);
    }
    return g;
  }

  destroy(): void {
    this.segBuffer.destroy();
    this.params.buffer.destroy();
    this.groups.clear();
  }
}
