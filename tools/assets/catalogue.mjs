/**
 * Everything the pipeline builds, in metres. Blender space (Z up) is used for directions.
 *
 * A stone recipe is a scan plus a story: how far the sea has rounded it, which joints run through it,
 * where salt has hollowed it out and which colours of the granite family it has.
 */

/** Granite tones of a sunny beach, as sRGB albedo: main, second, stain. */
const GREY = ['#b3aa9c', '#9c9283', '#a08a6c'];
const BEIGE = ['#bba98e', '#a69277', '#ab8d66'];
const PALE = ['#b5ac9f', '#a1988b', '#aa977c'];
const ROSE = ['#b9a08c', '#a58d7a', '#a27a5c'];
const OCHRE = ['#b4946b', '#a0825d', '#a97a4c'];
const UMBER = ['#6b5b4a', '#584c40', '#78603f'];
const BASALT = ['#39342f', '#2c2926', '#4a3a2c'];

/** The largest boulders get 2048 texels, the smaller ones reach the same density (2 to 4 mm per texel) with 1536. */
const large = (size) => ({
  size, sizeClass: 'large', texture: 2048, source4k: true, lod0: 60000, voxel: size / 215, subdiv: 2, charts: 8, scale: [0.75, 1.5], reach: 0.12 * size,
  fleck: { length: 0.0115 * Math.sqrt(size), coverage: 0.08 },
  wear: { round: 0.05 * size, relief: 0.016 * size, hollows: 0.9, bumps: 0.45 },
});
const medium = (size) => ({
  size, sizeClass: 'medium', texture: 1024, lod0: 24000, voxel: size / 190, subdiv: 2, charts: 7, scale: [0.6, 1.5], reach: 0.2 * size,
  fleck: { length: 0.0075 * Math.sqrt(size), coverage: 0.07 },
  wear: { round: 0.052 * size, relief: 0.014 * size, hollows: 0.75, bumps: 0.35 },
  crust: { height: 1.7, scan: 0.6 },
});
const small = (size) => ({
  size, sizeClass: 'small', texture: 1024, lod0: 10000, voxel: size / 170, subdiv: 2, charts: 6, scale: [0.5, 1.6], reach: 0.25 * size,
  fleck: { length: 0.0045 * Math.sqrt(size), coverage: 0.05 },
  wear: { round: 0.085 * size, relief: 0.012 * size, hollows: 0.6, bumps: 0.3 },
  crust: { height: 0.55, scan: 0.5 },
});
const stone = (base, over) => ({ ...base, ...over, wear: { ...base.wear, ...over.wear }, crust: { ...base.crust, ...over.crust }, fleck: { ...base.fleck, ...over.fleck } });

export const STONES = [
  // ---------------------------------------------------------------- large
  stone(large(3.0), {
    id: 'boulder_split', seed: 4, source: { model: 'namaqualand_boulder_04' },
    fleck: { coverage: 0.075 },
    joints: [
      { normal: [0.9, 0.35, 0.15], offset: 0.1, width: 0.08, depth: 0.2, warp: 0.2, seed: 3, side: 0.03 },
      { normal: [-0.25, 0.9, 0.4], offset: -0.15, width: 0.06, depth: 0.16, warp: 0.18, seed: 7, along: [0.9, 0.35, 0.15], from: -0.7, to: -0.2, side: 0.02 },
    ],
    spalls: [{ height: 0.03, freq: 0.7, seed: 11, level: 0.1 }],
    tone: { palette: GREY, contrast: 0.5, broad: 0.22, hueLow: 0.1, hue: 0.2, streaks: 0.2 },
  }),
  stone(large(4.0), {
    id: 'boulder_dome', seed: 12, source: { model: 'namaqualand_boulder_03', rotate: [8, -6, 20], stretch: [1.1, 1, 1.05] },
    fleck: { coverage: 0.1, cluster: 0.9 },
    wear: { round: 0.36, relief: 0.06, bumps: 0.35, grow: 0.03 },
    joints: [
      { normal: [0.8, -0.55, 0.1], offset: 0.35, width: 0.11, depth: 0.26, warp: 0.3, seed: 21, side: 0.05, bevel: 0.03 },
      { normal: [0.5, 0.85, 0.12], offset: -0.1, width: 0.1, depth: 0.24, warp: 0.26, seed: 25, side: 0.03, bevel: 0.03 },
      { normal: [0.1, 0.35, 0.95], offset: 0.1, width: 0.06, depth: 0.14, warp: 0.2, seed: 28, along: [0.5, 0.85, 0.12], from: 0.5, to: 1.1 },
    ],
    spalls: [{ height: 0.04, freq: 0.5, seed: 31, level: 0.05 }],
    tone: { palette: BEIGE, contrast: 0.45, broad: 0.22, hueLow: 0.1, hue: 0.2, streaks: 0.15 },
  }),
  stone(large(3.4), {
    id: 'boulder_whale', seed: 23, source: { model: 'namaqualand_boulders_01', object: 'namaqualand_rocks_01_a', rotate: [0, 0, 0], stretch: [1.1, 1, 1.25] },
    fleck: { coverage: 0.07 },
    wear: { round: 0.12, relief: 0.05, hollows: 1.0, bumps: 0.7 },
    joints: [{ normal: [0.95, 0.25, 0.1], offset: -0.45, width: 0.08, depth: 0.17, warp: 0.25, seed: 41, along: [0, 0, 1], from: 0.5, to: -0.1, bevel: 0.05, lip: 0.14 }],
    pits: [{ dir: [0.3, -0.8, 0.6], seed: 5, count: 14, radius: 0.16, deep: 0.28, area: 0.35 }],
    tone: { palette: PALE, contrast: 0.75, streaks: 0.25 },
  }),
  stone(large(1.7), {
    texture: 1536, id: 'boulder_skull', seed: 31, source: { model: 'moon_rock_02', rotate: [0, 0, 15], stretch: [0.95, 1.1, 1.05] },
    fleck: { coverage: 0.05, pale: 0.004 },
    wear: { round: 0.14, relief: 0.03, grow: 0.01 },
    pits: [
      { dir: [0.75, -0.2, 0.65], seed: 3, count: 17, radius: 0.11, deep: 0.42, area: 0.3, soft: 0.75, spread: 0.3, gap: 0.8, warp: 0.5 },
      { dir: [0.7, 0.1, 0.8], seed: 8, count: 4, radius: 0.055, deep: 0.8, area: 0.2, soft: 0.5, spread: 0.2, gap: 2.5, warp: 0.5 },
      { dir: [-0.6, 0.6, 0.5], seed: 9, count: 7, radius: 0.13, deep: 0.28, area: 0.3, soft: 0.9, spread: 0.3, gap: 0.9, warp: 0.5 },
    ],
    tone: { palette: ['#7d7163', '#695f53', '#7c6850'], contrast: 0.9, streaks: 0.2 },
  }),
  stone(large(1.6), {
    texture: 1536, id: 'boulder_black', seed: 44, source: { model: 'namaqualand_boulder_06', rotate: [0, 0, 0], stretch: [1.45, 1, 1.35] },
    fleck: { coverage: 0.02, pale: 0.018, length: 0.011 },
    wear: { round: 0.05, relief: 0.035, hollows: 0.9, bumps: 0.6 },
    crust: { height: 2.2, bias: 0.2 },
    tone: { palette: BASALT, contrast: 0.6, hue: 0.25, streaks: 0.1, scrub: 0.5, dirt: '#2b251e',
      veins: [{ normal: [0.8, 0.5, -0.3], offset: 0.08, width: 0.014, warp: 0.09, seed: 6, colour: '#8a8279', strength: 0.6 }] },
  }),
  stone(large(2.0), {
    texture: 1536, id: 'boulder_turtle', seed: 52, source: { model: 'namaqualand_boulder_05', stretch: [1, 1.35, 1.1] },
    fleck: { coverage: 0.03, pale: 0.03, length: 0.012 },
    wear: { round: 0.11, relief: 0.035, hollows: 0.85 },
    joints: [
      { normal: [0.97, 0.1, 0.2], offset: 0.18, width: 0.06, depth: 0.15, warp: 0.16, seed: 61, side: 0.03 },
      { normal: [0.3, 0.85, 0.4], offset: 0.1, width: 0.04, depth: 0.1, warp: 0.12, seed: 64, along: [0.97, 0.1, 0.2], from: 0.1, to: 0.35 },
    ],
    tone: { palette: UMBER, contrast: 0.75, streaks: 0.15, dirt: '#332a20' },
  }),
  stone(large(2.4), {
    texture: 1536, id: 'boulder_slab', seed: 63, source: { model: 'rock_07', stretch: [1.35, 1, 0.8] },
    fleck: { coverage: 0.02 },
    wear: { round: 0.12, relief: 0.04, hollows: 1.0, bumps: 0.4 },
    joints: [{ normal: [0.25, 0.95, 0.15], offset: 0.1, width: 0.07, depth: 0.16, warp: 0.22, seed: 71, side: 0.04, bevel: 0.03 }],
    tone: { palette: ['#94806b', '#7f6d5c', '#8f6c4b'], contrast: 0.45, hue: 0.1, hueLow: 0.06, streaks: 0.2 },
  }),
  // ---------------------------------------------------------------- medium
  stone(medium(0.62), {
    id: 'stone_peak', seed: 101, source: { model: 'moon_rock_03', stretch: [1, 1.05, 1.1] },
    fleck: { coverage: 0.1, cluster: 0.95 },
    wear: { round: 0.032 },
    crust: { height: 2.2, bias: 0.1 },
    tone: { palette: PALE, contrast: 0.9, streaks: 0.1 },
  }),
  stone(medium(0.85), {
    id: 'stone_loaf', seed: 113, source: { model: 'namaqualand_rocks_01', object: 'namaqualand_rocks_02_b', stretch: [1, 1.05, 1.25] },
    fleck: { coverage: 0.07 },
    wear: { round: 0.06, grow: 0.005 }, crust: { scan: 0.3, height: 1.3 },
    tone: { palette: BEIGE, contrast: 0.75,
      veins: [{ normal: [0.7, 0.6, 0.4], offset: 0.02, width: 0.018, warp: 0.04, seed: 16, colour: '#c9c0b2', strength: 0.7 }] },
  }),
  stone(medium(0.55), {
    id: 'stone_block', seed: 127, source: { model: 'moon_rock_05', rotate: [35, 0, 0] },
    fleck: { coverage: 0.08 },
    wear: { round: 0.042 },
    tone: { palette: GREY, contrast: 0.9 },
  }),
  stone(medium(0.7), {
    id: 'stone_wedge', seed: 139, source: { model: 'namaqualand_rocks_01', object: 'namaqualand_rocks_02_d', stretch: [1, 1, 1] },
    fleck: { coverage: 0.05 },
    crust: { scan: 0.35, height: 1.3 },
    tone: { palette: OCHRE, contrast: 0.8 },
  }),
  // ---------------------------------------------------------------- small
  stone(small(0.24), { id: 'cobble_rose', seed: 201, fleck: { coverage: 0.05 }, source: { model: 'namaqualand_rocks_01', object: 'namaqualand_rocks_02_a' }, tone: { palette: ROSE, contrast: 0.55, hue: 0.12, hueLow: 0.1 } }),
  stone(small(0.22), { id: 'cobble_slate', seed: 211, fleck: { coverage: 0.02, pale: 0.01 }, source: { model: 'namaqualand_rocks_01', object: 'namaqualand_rocks_02_c' }, tone: { palette: ['#6f6b69', '#5b5857', '#746352'], contrast: 0.7 } }),
  stone(small(0.18), { id: 'cobble_ochre', seed: 223, fleck: { coverage: 0.03 }, source: { model: 'namaqualand_stones_01', object: 'namaqualand_stones_01_b', stretch: [0.8, 1.15, 1.1] }, wear: { round: 0.022 }, tone: { palette: OCHRE, contrast: 0.7 } }),
  stone(small(0.16), { id: 'cobble_grey', seed: 227, fleck: { coverage: 0.08 }, source: { model: 'namaqualand_stones_01', object: 'namaqualand_stones_01_c', stretch: [1, 1, 1.2] }, tone: { palette: GREY, contrast: 0.8 } }),
  stone(small(0.17), { id: 'cobble_quartz', seed: 229, fleck: { coverage: 0.02 }, source: { model: 'namaqualand_stones_01', object: 'namaqualand_stones_01_e' }, tone: { palette: ['#beb7ab', '#aca599', '#b5a185'], contrast: 0.7 } }),
  stone(small(0.15), { id: 'cobble_flat', seed: 233, fleck: { coverage: 0.01 }, source: { model: 'namaqualand_stones_01', object: 'namaqualand_stones_01_d', stretch: [1, 1, 1.15] }, tone: { palette: UMBER, contrast: 0.7 } }),
  stone(small(0.2), { id: 'cobble_dark', seed: 239, fleck: { coverage: 0, pale: 0.012 }, source: { model: 'rock_09', stretch: [1.2, 1, 1.7] }, wear: { round: 0.016 }, tone: { palette: BASALT, contrast: 0.6, hue: 0.2 } }),
  stone(small(0.19), { id: 'cobble_egg', seed: 241, fleck: { coverage: 0.04 }, source: { model: 'namaqualand_boulders_01', object: 'namaqualand_rocks_01_a', rotate: [0, 0, 40], stretch: [1.15, 0.9, 1.3] }, tone: { palette: BEIGE, contrast: 0.9 } }),
];

/** Procedural shells. The scanned lambis sits in SCANS. */
export const SHELLS = [
  {
    id: 'shell_scallop', kind: 'bivalve', sizeClass: 'shell', seed: 3, size: 0.07, voxel: 0.00028, texture: 1024, lod0: 9000, charts: 2, scale: [0.6, 1.3],
    shape: { halfAngle: 57, centre: 0.96, dome: 0.2, ribs: 21, ribHeight: 0.03, rise: 0.62, fall: 2.4, sidePower: 2.6, wall: 0.026, ears: [0.3, 0.2] },
    tone: { palette: ['#dcc3aa', '#cfa283', '#b27a57'], chalk: 0.9, inner: '#e2d6c8' },
  },
  {
    id: 'shell_cockle', kind: 'bivalve', sizeClass: 'shell', seed: 8, size: 0.042, voxel: 0.00018, texture: 1024, lod0: 8000, charts: 3, scale: [0.6, 1.4],
    shape: { halfAngle: 80, centre: 0.86, dome: 0.36, ribs: 27, ribHeight: 0.028, rise: 0.4, fall: 2.6, sidePower: 3.0, wall: 0.038 },
    tone: { palette: ['#dccdb2', '#c2a27a', '#8d6a48'], chalk: 0.7, inner: '#e4dccf' },
  },
  {
    id: 'shell_snail', kind: 'snail', sizeClass: 'shell', seed: 5, size: 0.032, voxel: 0.00016, texture: 1024, lod0: 8000, charts: 7, scale: [0.6, 1.4],
    shape: { whorls: 5.35, growth: 1.85, offset: 0.82, drop: 2.1, flare: 0.1, cords: 20, threads: 36, depth: 3.6 },
    tone: { palette: ['#d2bfa2', '#94694a', '#c9a47c'], inner: '#e0cdb8' },
  },
];

/** Scans that keep their own shape and colours. */
export const SCANS = [
  { id: 'shell_lambis', sizeClass: 'shell', source: { model: 'lambis_shell' }, size: 0.14, texture: 1024, scale: [0.7, 1.2] },
  {
    id: 'driftwood', sizeClass: 'wood', source: { model: 'dead_quiver_trunk', object: 'dead_quiver_trunk_LOD0', rotate: [90, 0, 0] }, size: 1.9, texture: 1024, scale: [0.5, 1.2],
    tone: { saturation: 0.7, gain: 0.95 },
  },
  // The lagoon's campfire (world/camp): a bleached log to sit on, and dry branches to burn.
  {
    id: 'driftwood_log', sizeClass: 'wood', source: { model: 'dead_tree_trunk_02' }, size: 2.3, texture: 1024, lod0: 16000, scale: [0.6, 1.3],
    // Sun and salt bleach the bark to a silvery grey-brown.
    tone: { saturation: 0.4, gain: 2.3, tint: [1.0, 0.98, 0.93] },
  },
  { id: 'branch_crooked', sizeClass: 'wood', source: { model: 'dry_branches_medium_01', object: 'dry_branches_medium_01_b' }, size: 0.75, texture: 512, scale: [0.6, 1.3], tone: { gain: 1.1 } },
];

/** One atlas, sixteen shapes. `size` is the longest side, width and flat are relative to it. */
export const PEBBLES = {
  id: 'pebbles', seed: 9, texture: 1024, columns: 4, lod0: 190, scale: [0.4, 1.6],
  pebbles: [
    { id: 'pebble_00', size: 0.034, width: 0.78, flat: 0.5, palette: ['#8f8578', '#75695c'], flecks: 0.1 },
    { id: 'pebble_01', size: 0.026, width: 0.7, flat: 0.55, palette: ['#3b3734', '#2c2927'], gloss: 0.5 },
    { id: 'pebble_02', size: 0.03, width: 0.84, flat: 0.42, palette: ['#b9b0a2', '#a39888'], flecks: 0.06 },
    { id: 'pebble_03', size: 0.022, width: 0.66, flat: 0.5, palette: ['#a37c58', '#8c6746'] },
    { id: 'pebble_04', size: 0.028, width: 0.72, flat: 0.6, palette: ['#c9c1b4', '#b8ac9b'], gloss: 0.45 },
    { id: 'pebble_05', size: 0.036, width: 0.62, flat: 0.38, palette: ['#575049', '#453f3a'], band: '#a89e90' },
    { id: 'pebble_06', size: 0.024, width: 0.88, flat: 0.62, palette: ['#9a7a67', '#83655a'], flecks: 0.04 },
    { id: 'pebble_07', size: 0.02, width: 0.75, flat: 0.45, palette: ['#4b3f35', '#3a312a'] },
    { id: 'pebble_08', size: 0.032, width: 0.7, flat: 0.48, palette: ['#a99a83', '#8f806a'], band: '#5c5045' },
    { id: 'pebble_09', size: 0.018, width: 0.8, flat: 0.6, palette: ['#2e2c2b', '#232120'], gloss: 0.48, facets: 5 },
    { id: 'pebble_10', size: 0.027, width: 0.68, flat: 0.52, palette: ['#b59a78', '#a08363'], flecks: 0.03 },
    { id: 'pebble_11', size: 0.023, width: 0.82, flat: 0.4, palette: ['#7d7770', '#68625c'] },
    { id: 'pebble_12', size: 0.03, width: 0.6, flat: 0.5, palette: ['#665040', '#523f33'], flecks: 0.03, fleckColour: '#b0a596' },
    { id: 'pebble_13', size: 0.02, width: 0.9, flat: 0.66, palette: ['#d0c9bd', '#c2b7a6'], gloss: 0.42, facets: 4 },
    { id: 'pebble_14', size: 0.025, width: 0.74, flat: 0.36, palette: ['#8b6f58', '#735945'], band: '#b7a58f' },
    { id: 'pebble_15', size: 0.016, width: 0.78, flat: 0.55, palette: ['#97897a', '#7c6f62'], flecks: 0.08 },
  ],
};
