/**
 * The beach: a low sand cay in open water, the swell breaking on its seaward side. Its ground is
 * shaders/island.wgsl, its stones world/layout.ts.
 */
import islandCode from '../../shaders/island.wgsl?raw';
import { LAYOUT } from '../layout.ts';
import { farMapWgsl } from './farMap.ts';
import type { Scene } from './types.ts';

const terrain = /* wgsl */ `${islandCode}
fn scene_height(p: vec2f) -> f32 { return island_height(p); }
fn scene_shore(p: vec2f) -> f32 { return island_distance(p); }
// Beyond the square the shelf around the cay falls away to the open sea within 150 m. It starts at the
// depth the floor inside reaches all along the rim (island_height).
fn scene_far(p: vec2f) -> f32 {
  let r = length(max(abs(p) - vec2f(0.5 * DOMAIN_SIZE), vec2f(0.0)));
  return -(SHELF_DEPTH + (FAR_DEPTH - SHELF_DEPTH) * smoothstep(0.0, 150.0, r));
}
fn scene_farSplit(p: vec2f) -> vec2f { return vec2f(scene_far(p), 0.0); }
const SCENE_COVER = false;
const SCENE_TOP = 1.0e9;
${farMapWgsl()}
fn scene_cover(p: vec2f) -> vec4f { return vec4f(0.0); }
fn scene_surf(p: vec2f) -> f32 { return 0.0; }
`;

const shelter = /* wgsl */ `
// The cay shelters the water behind it: 1 in the open, down to 0.2 in its lee.
fn scene_shelter(xz: vec2f, heading: vec2f) -> f32 {
  let r = xz - ISLAND_CENTRE;
  let along = dot(r, heading);
  let across = abs(dot(r, vec2f(-heading.y, heading.x)));
  let width = 19.0 + 0.12 * max(along, 0.0);
  let shade = smoothstep(2.0, 16.0, along) * (1.0 - smoothstep(width * 0.55, width * 1.25, across)) * exp(-max(along, 0.0) / 120.0);
  return 1.0 - 0.8 * shade;
}
`;

export const BEACH: Scene = {
  id: 'beach',
  name: { de: 'Strand', en: 'Beach' },
  blurb: { de: 'Eine Sandinsel im offenen Meer, Brandung', en: 'A sand cay in the open sea, surf' },
  terrain,
  shelter,
  layout: LAYOUT,
  view: { eye: [-4, 1.7, 1.5], target: [3, -0.2, -5] },
  // The floor beyond 140 m lies deep under the open sea: the water alone shows it.
  reach: 140,
  top: 6,
  distantSurf: 1,
};
