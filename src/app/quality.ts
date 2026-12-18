/** Quality levels. Everything that scales with GPU power is listed here and nowhere else. */
import type { FloraQuality } from '../world/flora/Flora.ts';
import type { LifeQuality } from '../world/life/Life.ts';

export interface Quality {
  water: number;
  sand: number;
  caustics: number;
  causticGrid: number;
  shadow: number;
  /** Wind wave FFT size. */
  fft: 256 | 512;
  /** Quads per LOD patch. */
  patch: number;
  /** Upper limit of the internal resolution relative to the canvas. */
  scale: number;
  /** Seagrass, seaweed and marram, see world/life/Life.ts. */
  life: LifeQuality;
  /** Trees, shrubs and ferns of a scene that has them, see world/flora/Flora.ts. */
  flora: FloraQuality;
}

export type QualityName = 'low' | 'medium' | 'high' | 'ultra';

/** Plants per level: candidates per 2 m tile, leaves, reach of the detail levels and list capacities. */
const LIFE: Record<QualityName, LifeQuality> = {
  low: {
    field: 256,
    seagrass: { candidates: 110, full: 4, thin: 12, reach: 30, near: 5, band: 1.5, leaves: 3, segments: 4, farSegments: 2, caps: [8000, 16000] },
    marram: { cell: 1.6, near: 8, band: 2, reach: 34, leaves: 44, farLeaves: 12, segments: 4, farSegments: 2, caps: [900, 1500] },
    algae: { density: 20, fronds: 1, segments: 5 },
    shadows: false,
  },
  medium: {
    field: 256,
    seagrass: { candidates: 220, full: 5, thin: 16, reach: 40, near: 6, band: 2, leaves: 4, segments: 5, farSegments: 3, caps: [14000, 30000] },
    marram: { cell: 1.4, near: 10, band: 2.5, reach: 42, leaves: 70, farLeaves: 16, segments: 4, farSegments: 3, caps: [1400, 2500] },
    algae: { density: 30, fronds: 1, segments: 6 },
    shadows: true,
  },
  high: {
    field: 512,
    seagrass: { candidates: 360, full: 6, thin: 20, reach: 48, near: 8, band: 2.5, leaves: 5, segments: 6, farSegments: 3, caps: [22000, 44000] },
    marram: { cell: 1.2, near: 12, band: 3, reach: 50, leaves: 100, farLeaves: 22, segments: 5, farSegments: 3, caps: [2000, 3500] },
    algae: { density: 40, fronds: 2, segments: 7 },
    shadows: true,
  },
  ultra: {
    field: 512,
    seagrass: { candidates: 420, full: 8, thin: 24, reach: 56, near: 9, band: 3, leaves: 5, segments: 7, farSegments: 3, caps: [32000, 60000] },
    marram: { cell: 1.1, near: 14, band: 3, reach: 60, leaves: 104, farLeaves: 26, segments: 5, farSegments: 3, caps: [2600, 4500] },
    algae: { density: 50, fronds: 2, segments: 8 },
    shadows: true,
  },
};

export const QUALITY: Record<QualityName, Quality> = {
  low: { water: 768, sand: 1024, caustics: 1024, causticGrid: 384, shadow: 2048, fft: 256, patch: 32, scale: 0.6, life: LIFE.low, flora: { detail: 0.6, shadows: false, ground: 0.4 } },
  medium: { water: 1024, sand: 2048, caustics: 1536, causticGrid: 512, shadow: 3072, fft: 256, patch: 48, scale: 0.75, life: LIFE.medium, flora: { detail: 0.8, shadows: true, ground: 0.7 } },
  high: { water: 1536, sand: 2048, caustics: 2048, causticGrid: 768, shadow: 4096, fft: 256, patch: 64, scale: 1, life: LIFE.high, flora: { detail: 1, shadows: true, ground: 1 } },
  // Sand 2048 here too: 4096 costs about 1.45 ms instead of 0.45, and the fine relief already gives 6 mm near the visitor.
  ultra: { water: 2048, sand: 2048, caustics: 2048, causticGrid: 1024, shadow: 4096, fft: 512, patch: 64, scale: 1, life: LIFE.ultra, flora: { detail: 1.3, shadows: true, ground: 1 } },
};
