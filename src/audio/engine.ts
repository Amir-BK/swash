/**
 * Sound of the beach. Everything is synthesised live in an AudioWorklet from the
 * state of the simulation, there are no samples.
 *
 *   const audio = new AudioEngine();
 *   button.onclick = () => audio.unlock();      // browsers insist on a user gesture
 *   audio.update(frame);                        // once per rendered frame
 *   audio.trigger({ kind: 'step-wet', position, energy: 0.5 });
 */
import type { AudioEvent, AudioFrame } from '../app/contracts.ts';
import { createSynthNode } from './node.ts';
import { EVENT_SIZE, FRAME_SIZE, MIX_KEYS, packEvent, packFrame, type AudioMeter, type AudioMix, type WorkletMessage } from './protocol.ts';

export type { AudioMeter, AudioMix } from './protocol.ts';

/** `locked` waits for a user gesture, `failed` means this browser or device cannot play (see `error`). */
export type AudioEngineState = 'locked' | 'starting' | 'running' | 'suspended' | 'failed' | 'closed';

export interface AudioEngineOptions {
  /** 0..1, default 0.8. */
  volume?: number;
  muted?: boolean;
  seed?: number;
  /** Pause with the tab. Default true. */
  followVisibility?: boolean;
}

/** The synth is tuned and measured at this rate. The browser converts if the device runs at another one. */
const SAMPLE_RATE = 48000;
const FADE_SECONDS = 0.03;
/** The synth smooths over tens of milliseconds, more frames than this only cost messages. */
const FRAME_MS = 7;
/** After the fade the context sleeps, so a muted page costs no CPU. */
const SLEEP_MS = 180;

export class AudioEngine {
  /** Why `state` is `failed`. */
  error: Error | undefined;
  /** Called with every change of `state`. */
  onstatechange: ((state: AudioEngineState) => void) | undefined;
  /** Called about ten times a second after `setMetering(true)`. */
  onmeter: ((meter: AudioMeter) => void) | undefined;

  private current: AudioEngineState = 'locked';
  private context: AudioContext | undefined;
  private node: AudioWorkletNode | undefined;
  private master: GainNode | undefined;
  private starting: Promise<void> | undefined;
  private volume: number;
  private muted: boolean;
  private paused = false;
  private hidden = false;
  private metering = false;
  private readonly mix: Partial<AudioMix> = {};
  private readonly seed: number;
  private readonly frame = new Float32Array(FRAME_SIZE);
  private readonly event = new Float32Array(EVENT_SIZE);
  /** Counts calls of `apply`, so an outdated one knows that it has been overtaken. */
  private turn = 0;
  private lastFrame = 0;
  private readonly followVisibility: boolean;

  constructor(options: AudioEngineOptions = {}) {
    this.volume = clamp01(options.volume ?? 0.8);
    this.muted = options.muted ?? false;
    this.seed = options.seed ?? (Math.random() * 0x7fffffff) | 0;
    this.followVisibility = (options.followVisibility ?? true) && typeof document !== 'undefined';
    if (this.followVisibility) {
      this.hidden = document.hidden;
      document.addEventListener('visibilitychange', this.onVisibility);
    }
  }

  get state(): AudioEngineState { return this.current; }

  /**
   * Starts the sound. Call it from a click, key or touch handler; calling it on
   * every gesture is fine and cheap. Never rejects: check `state` and `error`.
   */
  unlock(): Promise<void> {
    if (this.current === 'closed') return Promise.resolve();
    // The context has to be woken inside the gesture itself, not after an await.
    if (this.context && this.audible && this.context.state !== 'running') void this.context.resume().catch(() => undefined);
    return (this.starting ??= this.start().catch((reason: unknown) => this.fail(reason)));
  }

  /** Gives everything back. The next `unlock` starts from scratch. */
  private fail(reason: unknown): void {
    if (this.current === 'closed') return;
    this.error = reason instanceof Error ? reason : new Error(String(reason));
    console.warn('[audio] no sound:', this.error.message);
    void this.context?.close().catch(() => undefined);
    this.context = this.node = this.master = this.starting = undefined;
    this.setState('failed');
  }

  private async start(): Promise<void> {
    this.setState('starting');
    this.error = undefined;
    const context = (this.context = createContext());
    context.onstatechange = () => this.syncState();
    void context.resume().catch(() => undefined);
    if (!context.audioWorklet) throw new Error('AudioWorklet needs a secure page (https or localhost)');
    const node = await createSynthNode(context, { seed: this.seed, mix: this.mix });
    if (this.state === 'closed') return;
    node.onprocessorerror = () => this.fail(new Error('the audio processor crashed'));
    node.port.onmessage = ({ data }: MessageEvent<AudioMeter>) => this.onmeter?.(data);
    const master = context.createGain();
    master.gain.value = 0;
    node.connect(master).connect(context.destination);
    this.node = node;
    this.master = master;
    if (this.metering) this.post({ meter: true });
    this.apply();
    this.syncState();
  }

  /** Perceived loudness 0..1. */
  setVolume(volume: number): void {
    if (Number.isFinite(volume)) this.volume = clamp01(volume);
    this.apply();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.apply();
  }

  /** Balance of the layers as linear gains around 1, see `AudioMix`. */
  setMix(mix: Partial<AudioMix>): void {
    for (const key of MIX_KEYS) if (mix[key] !== undefined) this.mix[key] = mix[key];
    this.post({ mix: this.mix });
  }

  /** Call once per rendered frame. When the calls stop, the sound fades out within a few seconds. */
  update(frame: AudioFrame): void {
    if (!this.listening) return;
    const now = performance.now();
    if (now - this.lastFrame < FRAME_MS) return;
    this.lastFrame = now;
    packFrame(frame, this.frame);
    this.post(this.frame);
  }

  /** One-shot sound. Dropped while nothing can be heard, so nothing piles up. */
  trigger(event: AudioEvent): void {
    if (this.listening && packEvent(event, this.event)) this.post(this.event);
  }

  /** Fades out and puts the audio thread to sleep, e.g. while the game is paused. */
  suspend(): Promise<void> {
    this.paused = true;
    return this.apply();
  }

  resume(): Promise<void> {
    this.paused = false;
    return this.apply();
  }

  /** The signal after the volume control, for an analyser or a recording. Exists once started. */
  get output(): AudioNode | undefined { return this.master; }

  setMetering(on: boolean): void {
    this.metering = on;
    this.post({ meter: on });
  }

  /** Releases the device for good. */
  async dispose(): Promise<void> {
    if (this.current === 'closed') return;
    this.setState('closed');
    this.turn++;
    if (this.followVisibility) document.removeEventListener('visibilitychange', this.onVisibility);
    this.node?.disconnect();
    await this.context?.close().catch(() => undefined);
    this.context = this.node = this.master = undefined;
  }

  /** Whether somebody wants to hear something right now. */
  private get audible(): boolean { return !this.paused && !this.hidden && !this.muted && this.volume > 0; }

  private get listening(): boolean { return this.node !== undefined && this.audible && this.context?.state === 'running'; }

  private readonly onVisibility = (): void => {
    this.hidden = document.hidden;
    void this.apply();
  };

  /** Brings gain and context in line with volume, mute, pause and visibility. */
  private async apply(): Promise<void> {
    const { context, master } = this;
    const turn = ++this.turn;
    if (!context || !master || context.state === 'closed') return;
    if (this.audible && context.state !== 'running') {
      await context.resume().catch(() => undefined);
      if (turn !== this.turn) return;
    }
    const now = context.currentTime;
    master.gain.cancelScheduledValues(now);
    master.gain.setTargetAtTime(this.audible ? this.volume * this.volume : 0, now, FADE_SECONDS);
    if (this.audible) return;
    await new Promise((done) => setTimeout(done, SLEEP_MS));
    if (turn === this.turn && context.state === 'running') await context.suspend().catch(() => undefined);
  }

  private post(message: WorkletMessage): void { this.node?.port.postMessage(message); }

  private syncState(): void {
    if (!this.node || this.current === 'failed' || this.current === 'closed') return;
    this.setState(this.context?.state === 'running' ? 'running' : 'suspended');
  }

  private setState(state: AudioEngineState): void {
    if (state === this.current) return;
    this.current = state;
    this.onstatechange?.(state);
  }
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

function createContext(): AudioContext {
  if (typeof AudioContext === 'undefined') throw new Error('Web Audio is not available');
  try {
    return new AudioContext({ latencyHint: 'interactive', sampleRate: SAMPLE_RATE });
  } catch {
    // Some devices refuse a fixed rate. The synth adapts to whatever it gets.
    return new AudioContext({ latencyHint: 'interactive' });
  }
}
