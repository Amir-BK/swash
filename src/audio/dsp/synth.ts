/**
 * The complete sound of the beach, independent of Web Audio: feed it packed
 * frames and events, render blocks of 128 stereo samples.
 */
import { EVENT, EVENT_KINDS, EVENT_SIZE, FRAME, FRAME_SIZE, type AudioMix } from '../protocol.ts';
import { BLOCK, clamp, followCoef, smoothstep } from './math.ts';
import { Random } from './random.ts';
import { Pose } from './spatial.ts';
import { Surf } from './surf.ts';
import { EventField } from './events.ts';
import { Wind } from './wind.ts';
import { Underwater } from './underwater.ts';
import { Master } from './master.ts';
import { Nature } from './nature.ts';
import { WeatherAudio } from './weather.ts';

/** Without a new frame for this long the scene is assumed to be paused and fades out. */
const STALE_SECONDS = 1.5;
/** Overall level: at volume 1 the surf meets the target levels in docs/notes/audio.md. */
const OUTPUT_GAIN = 1;

export class SwashSynth {
  readonly sampleRate: number;
  private readonly pose: Pose;
  private readonly surf: Surf;
  private readonly events: EventField;
  private readonly wind: Wind;
  private readonly underwater: Underwater;
  private readonly master: Master;
  /** Fire and animals of the place, silent on the open beach. */
  private readonly nature: Nature;
  /** Rain sheet, droplet patter, and spatialized rolling thunder. */
  private readonly weather: WeatherAudio;
  private readonly left = new Float64Array(BLOCK);
  private readonly right = new Float64Array(BLOCK);
  private readonly fadeIn: number;
  private readonly fadeOut: number;
  private fade = 0;
  /** Seconds since the last frame. */
  private silence = Infinity;

  constructor(sampleRate: number, seed: number) {
    this.sampleRate = sampleRate;
    const rng = new Random(seed);
    const blockRate = sampleRate / BLOCK;
    this.pose = new Pose(blockRate);
    this.surf = new Surf(sampleRate, new Random(rng.int()));
    this.wind = new Wind(sampleRate, new Random(rng.int()));
    this.underwater = new Underwater(sampleRate, new Random(rng.int()));
    this.events = new EventField(sampleRate, new Random(rng.int()), this.underwater.rings);
    this.master = new Master(sampleRate);
    // Drawn last from the generator, so the sounds of the beach keep their seeds.
    this.nature = new Nature(sampleRate, new Random(rng.int()));
    this.weather = new WeatherAudio(sampleRate, new Random(rng.int()));
    this.fadeIn = followCoef(0.12, blockRate);
    this.fadeOut = followCoef(0.9, blockRate);
  }

  /** Takes a packed frame, see `packFrame`. `at` is the offset into `data`. */
  setFrame(data: Float32Array, at = 0): void {
    if (data.length < at + FRAME_SIZE) return;
    this.pose.setTarget(
      data[at + FRAME.x], data[at + FRAME.y], data[at + FRAME.z],
      data[at + FRAME.forwardX], data[at + FRAME.forwardY], data[at + FRAME.forwardZ],
    );
    this.underwater.target = data[at + FRAME.submersion];
    this.wind.speed = data[at + FRAME.wind];
    this.surf.setFrame(data, at);
    const n = this.nature;
    n.daylight = data[at + FRAME.daylight];
    n.fauna = data[at + FRAME.fauna];
    n.fireX = data[at + FRAME.fireX]; n.fireY = data[at + FRAME.fireY]; n.fireZ = data[at + FRAME.fireZ];
    n.fire = data[at + FRAME.fire];
    n.shore = data[at + FRAME.shoreDistance];
    this.weather.rain = data[at + FRAME.rain];
    this.silence = 0;
  }

  setMix(mix: Partial<AudioMix>): void {
    const gain = (v: number | undefined, old: number): number => (v !== undefined && Number.isFinite(v) ? clamp(v, 0, 8) : old);
    this.surf.gainSurf = gain(mix.surf, this.surf.gainSurf);
    this.surf.gainFoam = gain(mix.foam, this.surf.gainFoam);
    this.surf.gainBed = gain(mix.bed, this.surf.gainBed);
    this.wind.gain = gain(mix.wind, this.wind.gain);
    this.underwater.gain = gain(mix.underwater, this.underwater.gain);
    this.events.gain = gain(mix.events, this.events.gain);
  }

  /** Takes a packed event, see `packEvent`. `at` is the offset into `data`. */
  trigger(data: Float32Array, at = 0): void {
    if (data.length < at + EVENT_SIZE) return;
    if (EVENT_KINDS[data[at + EVENT.kind] | 0] === 'thunder') {
      this.weather.triggerThunder(this.pose, data[at + EVENT.x], data[at + EVENT.y], data[at + EVENT.z], data[at + EVENT.energy], data[at + EVENT.size]);
      return;
    }
    this.events.trigger(data, at, this.pose);
  }

  /** Renders one block into `outL`/`outR` starting at `offset`. Never allocates. */
  render(outL: Float32Array, outR: Float32Array, offset: number): void {
    const { left, right, pose, surf, events, underwater } = this;
    this.silence += BLOCK / this.sampleRate;
    const fadeTarget = this.silence < STALE_SECONDS ? 1 : 0;
    const fadeStart = this.fade;
    this.fade += (fadeTarget - fadeStart) * (fadeTarget ? this.fadeIn : this.fadeOut);

    left.fill(0);
    right.fill(0);
    pose.update();
    underwater.update();
    events.submersion = underwater.depth;
    events.watch(pose, underwater.target);

    // Head just above the water and out at sea (negative shore distance): swimming.
    const afloat = smoothstep(0.5, 1.5, -surf.shoreDistance) * smoothstep(0.9, 0.5, pose.y) * (1 - underwater.depth);
    events.lap(pose, afloat * fadeTarget);

    surf.render(pose, left, right);
    events.render(pose, left, right);
    if (surf.bubbles.render()) add(surf.bubbles.left, surf.bubbles.right, left, right);
    if (events.rings.render()) add(events.rings.left, events.rings.right, left, right);
    this.wind.render(pose, 1 - underwater.depth, left, right);
    this.weather.render(pose, underwater.depth, left, right);
    this.nature.render(pose, 1 - underwater.depth, left, right);
    underwater.render(pose, left, right);

    const step = (this.fade - fadeStart) / BLOCK;
    let gain = fadeStart * OUTPUT_GAIN;
    for (let n = 0; n < BLOCK; n++) {
      gain += step * OUTPUT_GAIN;
      left[n] *= gain;
      right[n] *= gain;
    }
    this.master.render(left, right, 0.16 * (1 - 0.6 * underwater.depth), outL, outR, offset);
  }

  get ringCount(): number { return this.surf.bubbles.count + this.events.rings.count + this.underwater.rings.count; }
  get burstCount(): number { return this.events.bursts.active; }
  takeLimiter(): number { return this.master.takeLimiter(); }
}

function add(fromL: Float64Array, fromR: Float64Array, toL: Float64Array, toR: Float64Array): void {
  for (let n = 0; n < BLOCK; n++) { toL[n] += fromL[n]; toR[n] += fromR[n]; }
}
