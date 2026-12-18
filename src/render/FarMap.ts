/**
 * The ground beyond the simulated square, baked once at load for a scene that asks for it (SCENE_MAP in its
 * WGSL, world/scenes/types.ts), as engines keep terrain in height and splat maps instead of computing it
 * where it is drawn. The lagoon's land and placeholder wood took four evaluations of its shapes per pixel;
 * read from here it is a few texture reads. `ground` = (scene_far, canopy height, trees - rock, light in the
 * canopy): trees and bare rock never share a place, so one signed channel holds both, and the materials stay
 * within the 16 samplers a stage may have. A scene without a map gets a 1x1 stand-in that is never read.
 */
import { WORLD_WGSL } from '../app/contracts.ts';
import { Kernel, startup } from '../gpu/kernel.ts';
import { makeTexture } from '../gpu/textures.ts';
import noiseCode from '../shaders/noise.wgsl?raw';
import type { Scene } from '../world/scenes/types.ts';

/** 1 m texels over the lagoon's 1024 m: the crowns of the stand-in wood are 5 m across. */
const SIZE = 1024;
/** 2 m texels for the tops of the plants: their crowns are 5 to 10 m across. */
const CANOPY = 512;
/** Height of the canopy map where no plant stands: below everything. */
const NONE = -1.0e4;

/** A crown of a plant, as a sphere in the world (world/flora): centre and radius, metres. */
export interface Crown { x: number; y: number; z: number; r: number }

export class FarMap {
  readonly ground: GPUTexture;
  /**
   * The tops of the plants grown on the map's square (world/flora), which the ground leaves out: metres above datum,
   * far below everything where none stands. Filled once when they are placed (plant()); read by the water's mirror
   * (common.wgsl screen_reflection, sand.wgsl bed_solidTop), which needs to know where the wood stands behind the
   * trees in front.
   */
  readonly canopy: GPUTexture;
  private readonly square: { centre: [number, number]; size: number } | null;

  constructor(private readonly device: GPUDevice, scene: Scene) {
    const n = scene.farMap ? SIZE : 1;
    this.square = scene.farMap ?? null;
    this.ground = makeTexture(device, { label: 'far.ground', width: n, format: 'rgba16float' });
    this.canopy = makeTexture(device, { label: 'far.canopy', width: scene.farMap ? CANOPY : 1, format: 'r32float' });
    this.plant([]);
    if (!scene.farMap) return;
    const kernel = new Kernel(device, {
      label: 'far.bake',
      code: `${WORLD_WGSL}
${noiseCode}
${scene.terrain}
@group(0) @binding(0) var groundOut: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let n = textureDimensions(groundOut);
  if (any(id.xy >= n)) { return; }
  let xz = SCENE_MAP.xy + ((vec2f(id.xy) + 0.5) / vec2f(n) - 0.5) * SCENE_MAP.z;
  let far = scene_farSplit(xz);
  let cover = scene_cover(xz);
  textureStore(groundOut, id.xy, vec4f(far.x, far.y, cover.x - cover.y, cover.z));
}`,
    });
    startup(device, 'far.bake', () => {
      const encoder = device.createCommandEncoder({ label: 'far.bake' });
      const pass = encoder.beginComputePass({ label: 'far.bake' });
      kernel.dispatch(pass, kernel.group({ groundOut: this.ground }), n, n);
      pass.end();
      device.queue.submit([encoder.finish()]);
    });
  }

  /**
   * Writes the crowns of the plants into the canopy map: each a dome, the top of its sphere. A texel takes the highest
   * point within its square (the crowns are widened by half its diagonal), so that a sharp rim of a crown is not missed,
   * and a little more: fronds and twigs reach beyond the sphere that stands for the crown.
   */
  plant(crowns: Crown[]): void {
    const n = this.canopy.width;
    const data = new Float32Array(n * n).fill(NONE);
    const square = this.square;
    if (square) {
      const cell = square.size / n;
      const x0 = square.centre[0] - 0.5 * square.size;
      const z0 = square.centre[1] - 0.5 * square.size;
      const widen = 0.71 * cell + 1.0;
      for (const c of crowns) {
        const reach = c.r + widen;
        const i0 = Math.max(0, Math.floor((c.x - reach - x0) / cell)), i1 = Math.min(n - 1, Math.floor((c.x + reach - x0) / cell));
        const j0 = Math.max(0, Math.floor((c.z - reach - z0) / cell)), j1 = Math.min(n - 1, Math.floor((c.z + reach - z0) / cell));
        for (let j = j0; j <= j1; j++) {
          for (let i = i0; i <= i1; i++) {
            const d = Math.max(Math.hypot(x0 + (i + 0.5) * cell - c.x, z0 + (j + 0.5) * cell - c.z) - widen, 0);
            if (d >= c.r) continue;
            const k = j * n + i;
            data[k] = Math.max(data[k], c.y + Math.sqrt(c.r * c.r - d * d));
          }
        }
      }
    }
    this.device.queue.writeTexture({ texture: this.canopy }, data, { bytesPerRow: n * 4 }, [n, n]);
  }
}
