/** Audio thread entry. Vite bundles this file on its own, see node.ts. */
import { BLOCK } from './dsp/math.ts';
import { SwashSynth } from './dsp/synth.ts';
import { EVENT_SIZE, FRAME_SIZE, PROCESSOR_NAME, type AudioMeter, type AudioScore, type SynthOptions, type WorkletMessage } from './protocol.ts';

// The worklet global scope is not part of TypeScript's DOM library.
declare const sampleRate: number;
declare const currentFrame: number;
declare class AudioWorkletProcessor { readonly port: MessagePort }
declare function registerProcessor(name: string, processor: new (options: AudioWorkletNodeOptions) => AudioWorkletProcessor): void;

/** Blocks between two meter reports, about a tenth of a second. */
const METER_BLOCKS = Math.round((0.1 * sampleRate) / BLOCK);

class SynthProcessor extends AudioWorkletProcessor {
  private readonly synth: SwashSynth;
  private readonly score: AudioScore | undefined;
  private nextFrame = 0;
  private nextEvent = 0;
  private metering = false;
  private meterBlocks = 0;
  private sumL = 0;
  private sumR = 0;
  private peak = 0;

  constructor(options: AudioWorkletNodeOptions) {
    super();
    const { seed = 1, mix, score } = (options.processorOptions ?? {}) as SynthOptions;
    this.synth = new SwashSynth(sampleRate, seed);
    if (mix) this.synth.setMix(mix);
    this.score = score;
    this.port.onmessage = ({ data }: MessageEvent<WorkletMessage>) => {
      if (data instanceof Float32Array) {
        if (data.length === FRAME_SIZE) this.synth.setFrame(data);
        else if (data.length === EVENT_SIZE) this.synth.trigger(data);
      } else if ('mix' in data) this.synth.setMix(data.mix);
      else this.metering = data.meter;
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    const left = out[0];
    const right = out.length > 1 ? out[1] : left;
    for (let at = 0; at + BLOCK <= left.length; at += BLOCK) {
      if (this.score) this.follow(this.score, (currentFrame + at) / sampleRate);
      this.synth.render(left, right, at);
    }
    if (this.metering) this.meter(left, right);
    return true;
  }

  private follow(score: AudioScore, time: number): void {
    while (this.nextFrame < score.frameTimes.length && score.frameTimes[this.nextFrame] <= time) this.synth.setFrame(score.frames, this.nextFrame++ * FRAME_SIZE);
    while (this.nextEvent < score.eventTimes.length && score.eventTimes[this.nextEvent] <= time) this.synth.trigger(score.events, this.nextEvent++ * EVENT_SIZE);
  }

  /** The only place that allocates on this thread, and only while somebody looks at the meter. */
  private meter(left: Float32Array, right: Float32Array): void {
    for (let n = 0; n < left.length; n++) {
      const l = left[n], r = right[n];
      this.sumL += l * l;
      this.sumR += r * r;
      const a = Math.max(l, -l, r, -r);
      if (a > this.peak) this.peak = a;
    }
    if (++this.meterBlocks < METER_BLOCKS) return;
    const samples = this.meterBlocks * left.length;
    this.port.postMessage({
      left: Math.sqrt(this.sumL / samples), right: Math.sqrt(this.sumR / samples), peak: this.peak,
      limiter: this.synth.takeLimiter(), rings: this.synth.ringCount, bursts: this.synth.burstCount,
    } satisfies AudioMeter);
    this.meterBlocks = this.sumL = this.sumR = this.peak = 0;
  }
}

registerProcessor(PROCESSOR_NAME, SynthProcessor);
