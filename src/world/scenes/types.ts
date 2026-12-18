/**
 * A scene is a place the visitor can go: its ground, the shelter it gives from the open sea, the stones
 * on it and the view the visitor arrives at. Everything else (water, sand, light, sound, the hands) is
 * the same everywhere and reads the place only through this. A scene is chosen before the page builds
 * the world, see scenes/index.ts; another scene loads the page anew, as a game loads another level.
 *
 * The ground is WGSL, since the simulation and the materials evaluate it on the GPU:
 *
 *   terrain (needs noise.wgsl and WORLD_WGSL of app/contracts.ts):
 *     fn scene_height(p: vec2f) -> f32   the undisturbed sand inside the simulated square, metres above
 *                                        datum. Where there is water within 8 m of the rim of the square
 *                                        it has to reach -SHELF_DEPTH: the swell that drives the rim of
 *                                        the water solver is made for that depth.
 *     fn scene_shore(p: vec2f) -> f32    signed metres to the mean shoreline, positive inland. The ground
 *                                        water and the ears' distance to the surf follow it.
 *     fn scene_far(p: vec2f) -> f32      the ground beyond the square as drawn, sea floor or land, the
 *                                        tops of placeholder vegetation included. Meets scene_height at
 *                                        the rim.
 *     fn scene_cover(p: vec2f) -> vec4f  beyond the square: x = share of the ground under a canopy of
 *                                        trees, y = bare rock, z = light in the canopy (1 on top of a
 *                                        crown, 0 deep between crowns), w = height of the canopy above the
 *                                        ground, included in scene_far. Zero where it is sand.
 *     fn scene_farSplit(p: vec2f) -> vec2f  x = scene_far, y = the canopy's part of it (scene_cover.w).
 *     const SCENE_COVER: bool            whether scene_cover ever covers anything: only then the drawn
 *                                        ground standing above scene_far - w is taken for leaves.
 *     const SCENE_TOP: f32               metres above which nothing stands (Scene.top, or very high):
 *                                        the water's mirror rays end there.
 *     const SCENE_MAP: vec4f             the far map (Scene.farMap), as farMapWgsl() writes it.
 *     fn scene_surf(p: vec2f) -> f32     beyond the square: how much a wave breaks here at its crest,
 *                                        0..1, for surf far out that the solver does not reach.
 *   shelter (needs WORLD_WGSL only):
 *     fn scene_shelter(p: vec2f, heading: vec2f) -> f32
 *                                        share of the swell of the open sea (heading: where it runs) that
 *                                        reaches p: 1 in the open, less in the lee of land or a reef.
 */
import type { Text } from '../../app/settings.ts';
import type { Place } from '../../app/sun.ts';
import type { Layout } from '../Scenery.ts';

export type SceneId = 'beach' | 'lagoon';

export interface Scene {
  id: SceneId;
  name: Text;
  /** One line about the place, for the switch. */
  blurb: Text;
  /** WGSL of the ground, see above. */
  terrain: string;
  /** WGSL of the shelter from the open sea, see above. */
  shelter: string;
  /** Where the stones lie when the visitor arrives; a function places them on the ground as it came out. */
  layout: Layout;
  /** Scans the layout places by name beyond the stones (world/rocks), loaded only for this place: wood. */
  scans?: string[];
  /** The opening view: eye and the point it looks at, metres. */
  view: { eye: [number, number, number]; target: [number, number, number] };
  /** Metres from the middle up to which the ground is drawn (beyond it the water alone), and its highest point. */
  reach: number;
  top: number;
  /** Where scene_far and scene_cover are baked once at load (render/FarMap.ts) instead of being evaluated
   *  per pixel and vertex: worth it where they are costly. Centre (x, z) and size in metres. */
  farMap?: { centre: [number, number]; size: number };
  /** Loudness of the distant surf against the open beach, 0..1: a reef far off is only a murmur. */
  distantSurf: number;
  /** Plants of the place (world/flora). Its terrain then has `fn scene_flora(p: vec2f) -> vec4f`: x = the ground
   *  without canopy, y = scene_shore, z = metres into the wood (negative in front of it), w = 0..1 where plants
   *  may grow; baked once at load over `size` metres around `centre` and handed to `plant`. */
  flora?: { centre: [number, number]; size: number; plant: (field: FloraField) => Planting[] };
  /** What makes the place feel lived in at every hour (world/camp): a fire, small lights, animals, a grade. */
  mood?: SceneMood;
  /** Where on the globe the place lies, for the path of sun and moon (app/sun.ts); the beach's where left out. */
  sky?: Partial<Place>;
}

export interface SceneMood {
  /** A campfire: the middle of its stone ring on the sand (x, z), lit from dusk to dawn, and a log to sit on beside it. */
  camp?: { x: number; z: number; bench: { x: number; z: number; yaw: number } };
  /** Fireflies at night, in a box of the ground (x0, z0, x1, z1), metres. */
  fireflies?: { count: number; box: [number, number, number, number] };
  /** Glow of the plankton in stirred water at night, 0..1. */
  plankton: number;
  /** Animals heard from the land: birds by day, insects and frogs at night. 0 on an open beach, 1 by a wood. */
  fauna: number;
  /** Cover of low fair-weather cumulus over the place, 0..1 (render/sky): a warm island raises them by day. */
  cumulus?: number;
  /** Gains on red, green, blue of the picture by day and at a low sun (post/final.wgsl): the warmth of the place. */
  grade?: { day: [number, number, number]; low: [number, number, number] };
}

/** The baked scene_flora, read bilinearly; outside the baked square nothing grows (w = 0). */
export interface FloraField {
  at(x: number, z: number): [ground: number, shore: number, wood: number, grows: number];
}

/** One plant: a kind of the flora manifest, its foot, size factor, turn about the vertical and lean. */
export interface Planting {
  kind: string;
  x: number; y: number; z: number;
  scale: number;
  /** Radians about the vertical. */
  yaw: number;
  /** Lean: radians off the vertical, towards the direction `towards` (radians in the xz plane, 0 = +x). */
  lean?: number;
  towards?: number;
}
