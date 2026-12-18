/** Packs a recorded timeline into the arrays the worklet understands. */
import { EVENT_SIZE, FRAME_SIZE, packEvent, packFrame, type AudioScore } from '../../src/audio/protocol.ts';
import type { Timeline } from './beach.ts';

export function toScore(timeline: Timeline): AudioScore {
  const { frames, events } = timeline;
  const sorted = [...events].sort((a, b) => a.time - b.time);
  const score: AudioScore = {
    frameTimes: Float64Array.from(frames, (f) => f.time),
    frames: new Float32Array(frames.length * FRAME_SIZE),
    eventTimes: Float64Array.from(sorted, (e) => e.time),
    events: new Float32Array(sorted.length * EVENT_SIZE),
  };
  frames.forEach((f, i) => packFrame(f.frame, score.frames.subarray(i * FRAME_SIZE, (i + 1) * FRAME_SIZE)));
  sorted.forEach((e, i) => packEvent(e.event, score.events.subarray(i * EVENT_SIZE, (i + 1) * EVENT_SIZE)));
  return score;
}
