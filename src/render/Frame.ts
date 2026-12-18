/**
 * Per-frame globals for all render materials. One uniform array, addressed by
 * name on both sides: `frame.set('sun', ...)` here, `frame_sun()` in WGSL.
 *
 * The shader functions read the uniform variable directly. Handing the array to
 * them as a parameter looks tidier but makes the compiler copy it for every
 * pixel as soon as one access uses a variable index (measured: 8 ms instead of 0.6).
 */
import { Matrix4, Vector3, Vector4 } from 'three/webgpu';
import { uniformArray } from 'three/tsl';

const LAYOUT = {
  eye: 1,        // xyz camera, w time
  sun: 1,        // xyz direction to the sun, w drift mix
  sunLight: 1,   // rgb illuminance, w sea level
  grid: 1,       // water size, sand size, sun shadow strength, frame index
  view: 1,       // width, height, tan(fov/2), aspect
  guard: 1,      // the picture inside the opaque targets, which reach beyond it (View.guard): offset xy, size zw, in pixels
  caustic: 1,    // centre xy, shear xy
  caustic2: 1,   // extent, strength, camera under water 0..1, camera depth
  shadow: 1,     // cascade extents xy, texel of cascade 0, spare
  water: 1,      // rgb absorption per metre, w scattering scale
  scatter: 1,    // rgb scattering albedo tint, w turbidity
  wind: 1,       // xy direction of the prevailing wind, zw direction the waves run to
  look: 1,       // strength of the sun path
  lens: 1,       // near, far, frame time, spare
  viewProj: 4,
  invViewProj: 4,
  shadow0: 4,
  shadow1: 4,
  ambient: 9,    // spherical harmonics of the sky, rgb
  tail: 1,       // slope variance of unresolved ripples along and across the wind, wind direction
  swell: 1,      // centre of the island xy, travel direction zw
  swellWave: 12, // kx, kz, omega, phase
  swellAmp: 12,  // amplitude, velocity factor, direction xy
  haze: 1,       // rgb light lost per metre of air, w metres that the gusts have drifted
  landing: 1,    // window of the spray landing map: xy centre, z width in metres, see src/render/spray
  sandWindow: 1, // window of the fine sand relief: xy centre, z size in metres, w texels per side, see src/sim/sand/sample.wgsl
  underAbsorb: 1,  // rgb absorption per metre under water, see src/render/underwater/optics.ts
  underScatter: 1, // rgb scattering per metre under water, w strength of the clouds of sand and bubbles (Underwater.murk)
  underBed: 1,     // rgb reflectance of the bed
  fire: 1,         // a campfire (world/camp): xyz middle of its flames, the light's source; w reach of its light in metres
  fireLight: 1,    // rgb illuminance at 1 m from it, 0 where none burns; w height of the flames in metres
  cloud: 256,      // shadows of the cloud formations on the ground, see CLOUD_SHADE below and frame_cloud()
  mood: 1,         // x flames 0..1, y fireflies 0..1, z glow of the plankton 0..1, w radiance a dim ground has in the sky's light now (see world/camp)
  weather: 1,      // x overcast 0..1, y rain 0..1, z surface wetness 0..1, w cloudShadeActive (0 or 1)
  lightning: 1,    // xyz direction to active bolt, w flash illuminance in 10 klx
} as const;

export type FrameSlot = keyof typeof LAYOUT;

/**
 * The map of cloud shadows in the `cloud` slots: `cells` x `cells` shares of the sunlight that reach the ground, four
 * to a slot, row by row. A cell at c in -1..1 lies c / |c| * r km from the eye along x and z, with
 * r = near * ((1 + reach / near) ^ |c| - 1): fine close by, coarse far out. Cloud Lab draws it (panoShadow in
 * public/cloudlab/engine/index.mjs, by the same formula).
 */
export const CLOUD_SHADE = { cells: 32, near: 0.15, reach: 40 } as const;

const OFFSET = {} as Record<FrameSlot, number>;
let total = 0;
for (const key of Object.keys(LAYOUT) as FrameSlot[]) { OFFSET[key] = total; total += LAYOUT[key]; }
export const FRAME_SIZE = total;

export class Frame {
  readonly values = Array.from({ length: FRAME_SIZE }, () => new Vector4());
  readonly node = uniformArray(this.values as never, 'vec4').setName('FrameData');

  set(slot: FrameSlot, x: number | Vector3, y = 0, z = 0, w = 0): void {
    const v = this.values[OFFSET[slot]];
    if (typeof x === 'number') v.set(x, y, z, w);
    else v.set(x.x, x.y, x.z, y);
  }

  matrix(slot: FrameSlot, m: Matrix4): void {
    for (let c = 0; c < 4; c++) this.values[OFFSET[slot] + c].fromArray(m.elements, c * 4);
  }

  /** Row i of a multi-slot entry. */
  item(slot: FrameSlot, i: number, x: number, y: number, z: number, w = 0): void {
    this.values[OFFSET[slot] + i].set(x, y, z, w);
  }

  /** WGSL accessors. They need the uniform to be declared, see shader() in wgsl.ts. */
  static readonly wgsl = Object.entries(LAYOUT).map(([name, n]) => {
    const o = OFFSET[name as FrameSlot];
    const at = (i: number | string): string => `FrameData.value[${i}]`;
    if (name === 'ambient') {
      return `fn frame_ambient(n: vec3f) -> vec3f {
  // Irradiance from 9 coefficients that already include the cosine lobe.
  return max(${at(o)}.rgb + ${at(o + 1)}.rgb * n.y + ${at(o + 2)}.rgb * n.z + ${at(o + 3)}.rgb * n.x
    + ${at(o + 4)}.rgb * n.x * n.y + ${at(o + 5)}.rgb * n.y * n.z + ${at(o + 6)}.rgb * (3.0 * n.z * n.z - 1.0)
    + ${at(o + 7)}.rgb * n.x * n.z + ${at(o + 8)}.rgb * (n.x * n.x - n.y * n.y), vec3f(0.0));
}`;
    }
    if (name === 'cloud') {
      const { cells, near, reach } = CLOUD_SHADE;
      return `fn frame_cloud_cell(x: i32, y: i32) -> f32 {
  let i = clamp(y, 0, ${cells - 1}) * ${cells} + clamp(x, 0, ${cells - 1});
  return ${at(`${o} + i / 4`)}[i % 4];
}
// Share of the light of sun or moon that the cloud formations let through to the world position p.
fn frame_cloud(p: vec3f) -> f32 {
  if (${at(OFFSET.weather)}.w <= 0.0) { return 1.0; }
  let q = (p.xz - ${at(OFFSET.eye)}.xz) / 1000.0;
  let r = length(q);
  let s = min(log(1.0 + r / ${near}) / ${Math.log(1 + reach / near)}, 1.0);
  let g = (q / max(r, 1e-6) * s * 0.5 + 0.5) * ${cells}.0 - 0.5;
  let c = floor(g);
  let f = g - c;
  let x = i32(c.x);
  let y = i32(c.y);
  return mix(mix(frame_cloud_cell(x, y), frame_cloud_cell(x + 1, y), f.x), mix(frame_cloud_cell(x, y + 1), frame_cloud_cell(x + 1, y + 1), f.x), f.y);
}`;
    }
    if (name === 'swellWave' || name === 'swellAmp') return `fn frame_${name}(i: i32) -> vec4f { return ${at(`${o} + i`)}; }`;
    if (n === 4) return `fn frame_${name}() -> mat4x4f { return mat4x4f(${[0, 1, 2, 3].map((i) => at(o + i)).join(', ')}); }`;
    return n === 1 ? `fn frame_${name}() -> vec4f { return ${at(o)}; }` : '';
  }).join('\n');
}
