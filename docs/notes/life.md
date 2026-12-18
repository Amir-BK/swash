# Life on the beach: seagrass, seaweed, marram

Code: `src/world/life/`. Lab: `lab/life/` (`/lab/life/?still&quality=high`). Wiring: `App.ts` creates it and adds it to `View.extras`, `quality.ts` has a `life` entry per level, and the materials build on `Surfaces.base` (see "API").

## What exists

- **Seagrass** (Zostera marina) on the sandy bed from about 0.8 m below mean sea level outwards, in patches with bare sand between them. Shoots of 3 to 5 ribbon leaves (9 mm wide, 0.3 to 0.6 m long) fan out from the sheath. Near the eye every leaf is drawn; farther out each shoot is one wide strip. The two levels morph over a band, and the least width (half a pixel) shrinks with the morph, so nothing pops. Every vertex stays above the sand under it and a margin below the drawn water (about a third of the wind-wave height, 1.2 to 6 cm), so no leaf pokes through.
- **Seaweed** on the fixed stones: bladder wrack (Fucus vesiculosus) and sea lettuce (Ulva). It grows where the rock shader paints its algae, in a band around the waterline, placed once from the stone meshes (`algae.ts`, LOD 1).
  - Wrack: a stalk that forks, and one arm forks again; the straps curl, narrow to a stalk and end round, some in a yellowish receptacle. Air bladders sit in pairs at uneven spacing and in uneven sizes. Dark olive brown; wet, it is smooth and glints in spots.
  - Sea lettuce: up to three small lobes, ruffled, translucent and ragged at the rim, with a few holes.
  - Under water the fronds float up and stream with the current, and lie flat a margin below the surface (level from the surface at full resolution, the lower of it and the felt level). Out of the water they fall: fronds that grow on the top of a stone lie on it (map of solids), all of them lie on the sand, fronds on a flank or under a bulge hang. They stay wet and glossy as long as the stone around them (`foam.w`, the height the water reached lately).
  - Fronds out of the view frustum or beyond 32 m fold to a point before their vertex work.
- **Marram** (Ammophila arenaria) in clumps on the dunes above the reach of the swash: up to three tussocks per cell where the cover noise is high, none where it is low, wider in dense spots, smaller next to stones. Grey-green rolled leaves with a dense core; some dead straw; flower spikes with a pale spindle-shaped ear. A tussock leans as a whole with the gusts, which run over the dune as patches together with the cat's paws on the water (`ocean_gusts`); only the leaf tips quiver a little (see "Wind in the marram"). They cast sun shadows.

Everything is placed at run time from the live sand height and mean sea level (y = 0), never from fixed coordinates or a depth profile. If the waves move the sand, meadows, tussocks and buried holdfasts follow.

## How it works

1. **Lean field** (`field.wgsl`, 256 or 512 cells over the 72 m square): a damped spring per cell. Under water the target is `u / (|u| + 0.12)` of the depth-mean current (Luhar and Nepf), 0.6 Hz, damping 0.8. In the dry it is the wind times `v² / (v² + 64)` with gusts, 0.8 Hz, damping 0.45. A second texture keeps the water level the fronds feel (up in 0.06 s, down in 0.16 s). Both keep last frame's value for motion vectors. Broken cells (not a number, absurd values) restart at their target.
2. **Time jumps**: when `world.time` moves more than 0.25 s between two encodes (app warm-up, `debug.advance`), the field restarts in the current state and motion vectors are zero for that frame.
3. **Scatter** (`scatter.wgsl`, every frame): seagrass in 2 m tiles with a ranked low-discrepancy set of candidates, thinned by 1/d and then 1/d², survivors widened by 1/keep; marram on a grid with up to three candidates per cell. Culled to the frustum, also keeping plants whose shadow is in view (towards the sun, refracted under water). Stones are tested at the centre and four points on the rim. Written to near and far lists, drawn with indexed indirect draws.
4. **Materials**: NodeMaterials with WGSL entry points per species (`*_main`, `*_fragment`) on the libraries of every surface material (`Surfaces.base`), plus `plants.wgsl` and `light.wgsl`. Leaves are lit on both sides, with translucency, caustics, sun shadow and the refracted sun. Below the membrane that the water map keeps over a stone, seaweed counts as under water.
5. **Shadows** (`shadow.wgsl`): depth-only draws into the SunShadow cascades after the stones and the sand. Seagrass: every shoot (near and far list) as one strip into cascade 0, fading out towards the rim of the cascade. Marram: leaf by leaf into both cascades; a leaf thinner than a texel casts a whole texel with probability width / texel. Half the segments. Seaweed casts no shadow.

## Wind in the marram

What the real plant does. Marram leaves are rolled, stiff, 2 to 6 mm across and up to about 0.9 m long. In wind a tussock leans as a whole and comes back with each gust. Gusts cross a dune as patches, so neighbours lean one after another, like the waves seen running over grain fields (honami; Finnigan 1979, Py et al. 2006). A rolled leaf of this length bends at roughly 0.5 to 1 Hz as a cantilever. Cereal shoots of similar size, which carry a heavy ear, measure 1.0 to 1.6 Hz, and a single shoot has a damping ratio of about 0.08. In wind the air adds much more damping (de Langre 2008). Only the tips and dry leaves quiver faster, and by little. Games split the motion the same way: a main bend of the whole plant from a wind field whose gust pattern scrolls downwind (Ghost of Tsushima), plus a small detail bend of leaf edges with a phase per leaf (Crysis, Sousa 2007).

How it is drawn.
- Field (`field.wgsl`, dry part): a spring at 0.8 Hz with damping ratio 0.45. A tussock follows a gust with a little lag and comes back with a small rebound. Gusts are the sea's cat's paws (`ocean_gusts`, patches 14 to 140 m long that pass in 5 s to over a minute at 3.2 m/s) plus patches about 4.5 m long and 4.2 m wide that run downwind at the wind's own speed. Life.ts integrates that speed into `drift` (in `FieldParams`), so the patches do not depend on how fast the sea's gust pattern drifts (`GUST_DRIFT` in `WindWaves.ts`). At the default 3.2 m/s, within a few seconds, a tussock's lean moves mostly at 0.3 to 1 Hz (58 % of the motion, median of 8 tussocks): it leans and comes back every one to three seconds, and its neighbour 1.2 m downwind follows about 0.4 s later. The old finer streaks (about 1.2 Hz at a point) are gone.
- Leaf (`marram.wgsl`): each leaf bends by the field's lean times its own give (1 to 1.45, spikes 0.65), and nothing else moves a whole leaf. The outer half quivers (`life_quiver`). The displacement grows with the square of the way out, runs across the leaf only (no stretching), and traces a small loop across and along the wind, both at the beat. The beat is 1.5 to 2.2 Hz, shared by the tussock with a small phase shift per leaf; dry leaves beat 10 % faster. The tip amplitude is length × g × 0.07 (dry 0.09), where g = lean / sqrt(1 + (lean / 0.35)²) follows the lean in a light breeze and levels off towards 0.35 in strong wind (0.16 at 3.2 m/s, 0.3 at 9 m/s). Measured at the tips: 0.37 cm rms at 3.2 m/s and 0.6 cm at 9 m/s. Spikes do not quiver. Without wind nothing moves.
- Motion vectors: every vertex is computed twice, now and with the lean (`sway.zw`) and the clock (`clock.y`) of the frame before. Measured error: below 0.01 mm, the rounding of the readback.

Why the grass looked blurry. TAA, not the motion vectors. Each pixel takes its history along the motion of the nearest surface in its 3 x 3 neighbourhood. Before, every leaf swung as a stiff stick on its own: two sines at 1 to 2.5 Hz across the wind and 1.6 to 4 Hz along it, random phases, (0.02 + 0.2 × lean) rad across and 0.35 × lean along. Within a tussock that one motion was wrong for most leaves. The clip box, which spans leaf and sand, kept their ghosts. The same instant converged without motion was crisp. A single frame without history is sharp but broken into dots (aliasing).

Measured, first change: 1280x720, high, the dune at (-4, 4) with the eye 1.7 m over the sand, looking at (3, 16), wind 3.2 m/s. This view looks down the wind: the default wind (60 degrees, towards +x and +z) blows from behind the eye almost along the line of sight, which hides most of the lean's motion on screen. 64 leaves of 8 tussocks at 3 to 11.5 m, 360 frames at 60 fps, tip of each leaf from the real `marram_point` on the GPU. Sharpness: mean luminance gradient in a 640 x 360 crop around the tussocks.

| | before | after the first change |
|---|---|---|
| tip motion, rms / peak to peak | 2.3 / 8.3 cm | 1.7 / 6.4 cm |
| part of it from the leaf's own motion, rms | 2.0 cm at 1.5 to 2.5 Hz (along the wind up to 4 Hz) | 0.6 cm at 1.5 to 2.4 Hz, outer half only |
| part of it from the field, rms | 1.1 cm, below 0.4 Hz | 1.6 cm, 0.17 to 0.33 Hz |
| leaves of one tussock moving together (correlation across / along the wind) | 0.0 / 0.3 | 0.3 to 0.9 / 0.9 to 1.0 |
| share of the tip's motion power above 1.5 Hz | 71 % | 13 % |
| lean of two neighbours 1.2 m apart along the wind, correlation | 0.70 | 0.91; 0.99 with the downwind one 0.3 s later |
| tip speed on screen, rms / max | 0.49 / 4.1 px per frame | 0.21 / 3.0 px per frame |
| sharpness while moving, side light / against the light / default evening light | 18.8 / 19.2 / 20.8 | 22.3 / 23.5 / 25.0 |
| the same vs. the same instant held still: side light / against the light | 76 % / 73 % | 89 % / 88 % |
| at 9 m/s | not measured | tip 3.2 cm rms, quiver 1.5 cm at 2 to 2.5 Hz (49 % of the power), field 2.7 cm at 0.25 to 0.75 Hz; sharpness 82 % |

GPU time is unchanged within the noise (`life` 0.036 / 0.037 ms, `life.shadow` 0.037 / 0.037 ms, opaque pass 0.42 / 0.41 ms). An internal resolution of 0.75, which the dynamic resolution may pick on a busy machine, costs the still grass a further 9 % of its sharpness.

Second change, across the wind. Seen across the wind, the quiver's part along the wind was what moved on screen. It ran at twice the beat (3 to 5.5 Hz) and set the tip speed: at 9 m/s dry leaves near the eye jumped up to 7 px a frame and smeared under TAA. Now that part runs at the beat, dry leaves quiver less (0.09 instead of 0.13 of the length, beat × 1.1 instead of × 1.25), the quiver levels off in strong wind, and the gust patches are shorter (4.5 instead of 6.7 m), which moves the lean from below 0.3 Hz towards 0.3 to 1 Hz.

Measured: 1280x720, high, the eye 1.7 m over the sand at (0, 13), looking at azimuth -30 degrees, straight across the default wind of 60 degrees (it blows from left to right on screen). 64 leaves of 8 tussocks at 2.5 to 11.5 m. The old and the new leaf code ran on the same lean field and clock in one run: 600 frames at 3.2 m/s, 480 at 9 m/s. The lean and the pictures before come from an earlier run of the same view, lights and crop. Sharpness: moving frame against the same instant converged without motion, in a 640 x 360 crop around the near tussocks; against the light (sun 12 degrees up, 14 degrees off the view) unless noted. Green / dry leaves.

| | before | after |
|---|---|---|
| quiver speed at the tip, rms, 3.2 m/s | 7.6 / 13.5 cm/s | 5.0 / 5.6 cm/s |
| quiver speed at the tip, rms, 9 m/s | 17.2 / 35.1 cm/s | 7.9 / 9.6 cm/s |
| whole tip speed, rms, 3.2 m/s; 9 m/s | 8.0 / 13.7; 19.4 / 36.1 cm/s | 5.5 / 6.0; 12.0 / 12.9 cm/s |
| speed of the lean alone at the tips, rms, green, 3.2 m/s; 9 m/s | 1.7; 7.8 cm/s | 2.4; 8.9 cm/s |
| quiver at the tip, rms, 3.2 m/s; 9 m/s | 0.44 / 0.65; 1.0 / 1.7 cm | 0.37 / 0.38; 0.57 / 0.65 cm |
| frequency of the quiver along the wind, the motion seen on screen | 4 Hz (dry 3.3 to 4.1 Hz) | 2 Hz (dry 2.2 Hz) |
| tip speed on screen, rms / max, 3.2 m/s; 9 m/s | 0.19 / 2.0; 0.49 / 7.1 px per frame | 0.11 / 1.2; 0.27 / 2.4 px per frame |
| share of the lean's motion at 0.3 to 1 Hz (5 s windows, above 0.15 Hz, median of 8 tussocks), 3.2 m/s; 9 m/s | 28 %; 38 % | 58 %; 48 % |
| leaves of one tussock moving together on screen (correlation), 3.2 m/s; 9 m/s | 0.91 to 0.98; 0.73 to 0.98 | 0.96 to 0.99; 0.90 to 0.99 |
| sharpness moving vs still, 3.2 m/s: against the light / front light (sun 42 degrees up, behind the eye) / side light (25 degrees up, from the left) | 87 % / 86 % / not measured | 89 % / 88 % / 91 % |
| the same at 9 m/s, against the light | 79 % | 81 % |
| the same down the wind (the first change's view, side light) | 89 % | 91 % |

The leaves' "was" position matches the drawn one of the frame before to below 0.01 mm. Eight frames over 2 s at 3.2 m/s keep their sharpness (29.6 to 30.7) and show no ghosts and no shimmer. GPU time is unchanged: `life` 0.035 ms (0.034 before), `life.shadow` 0.034 ms (0.035), opaque pass 0.51 ms (0.50); at 9 m/s 0.035, 0.036 and 0.54 ms (0.034, 0.036, 0.54).

## API

```ts
import { Life } from '../world/life/Life.ts';
const life = new Life(view, world, quality.life);       // + { rocks: placed } for seaweed on the fixed stones
view.scene.add(life.group);
view.extras.push(life);   // View.render calls life.encode(pre, profiler) after the sun shadow
```

- `encode(encoder, profiler?)`: steps the field, scatters, draws the shadows. Profiler labels: `life` (compute) and `life.shadow`.
- Reads `world.water.flow`, `.surface`, `.foam`, `world.sand.height`, `world.solids.texture`, `world.waves.wind`, `.travel`, `.stats.significantHeight`, `world.time`, and View's shared texture nodes (ping-pong swaps reach it).
- `datum`: mean sea level (0), the level the plants grow by; a tide does not move them.
- `group.visible = false` switches everything off, shadow draws included.
- `field`, `read()` (instance counts), `sample(list, n)` and `fronds` are for labs and tests. `dispose()` frees all buffers.
- `LifeQuality` is the type of the `life` entry in `app/quality.ts`.

## Quality

| level | field | seagrass cand./tile, leaves, near | marram cell, leaves near/far | seaweed density, fronds/tuft, segments | shadows |
|---|---|---|---|---|---|
| low | 256 | 110, 3, 5 m | 1.6 m, 44 / 12 | 20, 1, 5 | no |
| medium | 256 | 220, 4, 6 m | 1.4 m, 70 / 16 | 30, 1, 6 | yes |
| high | 512 | 360, 5, 8 m | 1.2 m, 100 / 22 | 40, 2, 7 | yes |
| ultra | 512 | 420, 5, 9 m | 1.1 m, 104 / 26 | 50, 2, 8 (2042 fronds) | yes |

## Budget (measured)

2560x1440, ultra, in the app with water, spray and post, Life added as the wiring does it (with seaweed), 150 frames per state:

| view | `life` | `life.shadow` | opaque pass with / without plants | instances (seagrass near, far; marram near, far) |
|---|---|---|---|---|
| meadow | 0.048 | 0.027 | 4.05 / 4.64 | 3895, 17830; 0, 0 |
| wading | 0.048 | 0.029 | 4.00 / 4.06 | 5712, 16628; 0, 0 |
| stones | 0.046 | 0.028 | 3.91 / 3.74 (no seaweed 3.44) | 0, 3757; 0, 404 |
| dune | 0.046 | 0.067 | 2.23 / 1.95 | 0, 6746; 308, 36 |

- `life` + `life.shadow` cost 0.07 to 0.11 ms. The opaque pass moves by ±0.3 to 0.6 ms between moments (the water moves), so the plants' share in it is below what on/off runs resolve; the largest difference, +0.28 ms at the dune, puts the worst case at about 0.4 ms (target 0.5 ms).
- Seaweed in the opaque pass, frozen world at 720p (vertex work does not depend on resolution): under 0.05 ms with the stones in view, nothing measurable with them behind the eye.
- Building Life with the seaweed: 39 ms on the main thread at startup.
- Memory: lists 3.2 MB on ultra, field 8 MB at 512², fronds about 0.1 MB.

## Lab

`/lab/life/` runs the real World, View, stones and scenery. Parameters: `?still`, `?quality=`, `?time=`, `?wind=`, `?windAngle=`, `?off`, `?noalgae`, `?standin`. `window.lab`: `run(s)`, `advance(s, frames)` (time jump as in the app), `render(frames)`, `look(p, at, fov)`, `water(on)`, `plants(on)`, `wind(speed, angle)`, `lean(points)`, `counts()`, `fronds()`, `sample(list, n)`, `timing(frames)`. Captures: `shots/life/` (`fix*`, `final-1440-*`).

## Sources

- Eelgrass: MarLIN, https://www.marlin.ac.uk/species/detail/1282 ; Maryland DNR, https://dnr.maryland.gov/waters/bay/Documents/SAV/eelgrass.pdf ; Go Botany, https://gobotany.nativeplanttrust.org/species/zostera/marina/
- Blades in flow and waves: Luhar and Nepf (2011), https://dspace.mit.edu/entities/publication/6502a334-04fd-4ea7-a556-06a85dd207e1 ; Luhar and Nepf (2016), https://arxiv.org/abs/1510.01237
- Marram: https://www.wikipedia.org/wiki/Ammophila_arenaria ; NZPCN, https://www.nzpcn.org.nz/flora/species/ammophila-arenaria/ ; Wildlife Trusts, https://www.wildlifetrusts.org/node/3374
- Bladder wrack: Seaweed.ie, https://www.seaweed.ie/descriptions/Fucus_vesiculosus.php ; MarLIN, https://www.marlin.ac.uk/species/detail/1330
- Sea lettuce: Seaweed.ie, https://www.seaweed.ie/descriptions/Ulva_lactuca.html ; MarLIN, https://www.marlin.ac.uk/species/detail/1467
- Plants in wind: de Langre (2008), Effects of wind on plants, https://doi.org/10.1146/annurev.fluid.40.111406.102135 ; Py, de Langre and Moulia (2006), frequency lock-in and honami, https://hal.science/hal-00158367 ; Finnigan (1979), Turbulence in waving wheat ; Brunet, Finnigan and Raupach (1994), gusts over a waving canopy run faster than the wind inside it, https://doi.org/10.1007/BF00709238
- Frequencies and damping of cereal shoots: canopy video of 16 cultivars, https://pmc.ncbi.nlm.nih.gov/articles/PMC6533727/ ; Sterling et al. (2003) and later lodging work, https://e-space.mmu.ac.uk/634420/ , https://eprints.lancs.ac.uk/id/eprint/143618
- Grass in games: Sousa (2007), Vegetation procedural animation and shading in Crysis, GPU Gems 3 ch. 16, https://developer.nvidia.com/gpugems/GPUGems3/gpugems3_ch16.html ; Wohllaib (2021), Procedural grass in Ghost of Tsushima, GDC, https://gdcvault.com/play/1027214/

## Limits

- From standing height through 1 m of water a meadow is mostly a darker patch; single leaves show from about 3 m, or from above.
- Seaweed casts no shadow. Fronds on a steep convex flank hang off it instead of lying on it: the map of solids only knows the top. Sea lettuce lying on a stone still reads as a flat sheet.
- Marram flower spikes stand out as pale sticks over the crest from afar.
- Marram gusts are a drifting noise, not the canopy's own waves: no lock-in to the plants' frequency. Over minutes most of the lean's swing comes from the sea's cat's paws, below 0.1 Hz (a numpy port of the field over 10 minutes); within a few seconds most of it lies at 0.3 to 1 Hz.
- Moving marram is still a little softer than still marram under TAA: 89 to 91 % of the sharpness at 3.2 m/s, 81 % at 9 m/s. At 9 m/s the lean moves the tips about as fast as the quiver (8.9 against 7.9 to 9.6 cm/s rms), and a leaf near the eye moves up to 2.4 px a frame.
- Not checked: the view from below the water surface, medium quality, and a moving camera with the grass in wind.
- Wrack line (seaweed remains, shells, driftwood) and animals (fish, crabs, gulls) are not in this module.
