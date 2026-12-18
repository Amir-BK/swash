/** Renders a scene through the real worklet, faster than real time. */
import { createSynthNode } from '../../src/audio/node.ts';
import type { AudioMix } from '../../src/audio/protocol.ts';
import { SCENES, type SceneName, type SceneOptions } from './beach.ts';
import { toScore } from './score.ts';

export interface RenderOptions extends SceneOptions { seconds?: number; rate?: number; mix?: Partial<AudioMix> }

export interface Rendering {
  buffer: AudioBuffer;
  seconds: number;
  /** Wall clock time of the whole render relative to its duration, 0.08 = 8 percent of one core. */
  load: number;
}

export async function renderScene(name: SceneName, options: RenderOptions = {}): Promise<Rendering> {
  const { seconds, rate = 48000, mix, seed = 1, ...scene } = options;
  const timeline = SCENES[name](seconds, { seed, ...scene });
  const context = new OfflineAudioContext(2, Math.ceil(timeline.seconds * rate), rate);
  const node = await createSynthNode(context, { seed: seed * 7919, mix, score: toScore(timeline) });
  node.connect(context.destination);
  const start = performance.now();
  const buffer = await context.startRendering();
  return { buffer, seconds: timeline.seconds, load: (performance.now() - start) / 1000 / timeline.seconds };
}
