# The lagoon

The lagoon is the second place next to the beach. It is meant to look like this: a sheltered lagoon closed in by wooded land. On the left a curved sand beach lies under palms. On the right a wooded headland stands on rocks. Between them a narrow gap opens to the sea, with surf beyond it. In the evening the sky over it turns pink and lilac.

## How a place is built

- `src/world/scenes/`: one `Scene` per place (types.ts documents the contract), `SCENES` and `sceneById` in index.ts.
  - beach.ts wraps the cay (shaders/island.wgsl).
  - lagoon.ts and lagoon.wgsl are the lagoon.
- A scene gives:
  - WGSL for the ground: `scene_height` (the sand inside the simulated square), `scene_shore` (signed distance to the shoreline), `scene_far` / `scene_farSplit` (the ground beyond the square as drawn), `scene_cover` with `SCENE_COVER`, and `scene_surf`.
  - Optionally a far map (`farMap`, render/FarMap.ts): scene_far and scene_cover baked once at load into one 1024² rgba16float texture (8 MB, 1 m texels), as engines keep terrain in height and splat maps. Sand and water read it instead of evaluating the ground per pixel; outside it they evaluate as before. The beach has none.
  - WGSL for the shelter of the swell: `scene_shelter`.
  - The stones (`layout`, a list or a function of the settled ground).
  - The opening view, `reach` and `top` for the land patches, and `distantSurf`, the loudness of surf out of reach.
  - Optionally `flora`, `mood`, `sky` and `scans` (below). The beach has none of them and loads none of their assets.
- The scene is chosen once per page load.
  - `?scene=beach|lagoon` overrides it for one visit (Settings.hold: shown, not stored). Otherwise the `scene` setting decides it (group "Ort / Place" in the panel, and a row in the pause menu).
  - Changing the setting shows a toast for 4 s with "Stay" (undo instead of "are you sure?"), then loads the page again without the address flag. What was built in the sand is lost with the load. Everything that holds the ground (sand grid, water solver, materials, physics) is built for one scene; nothing switches at run time.
- World, Sand (SandNext), Water, Surfaces, View and Patches take the scene. seaSample's `sea_at` calls `scene_shelter`, so every shader that includes it also includes `scene.shelter` (lab/water/tests.ts as well).
- The beach renders as it did before scenes existed: screenshots (start view, overview, sea) differ by at most 28 of 255 in 0.003 % of the pixels, from the moving foam. GPU time is 0.84 ms on both (1280×720, medium).

## Ground, water and swell

- The shape is signed distances (lagoon.wgsl).
  - The basin is an ellipse around (22, −72), joined with a broad bay around (0, −32) whose beach runs across the whole simulated square 12 to 22 m in front of its back edge. So the square holds the beach and nothing else, and the wood can begin where the square ends (where the beach is wider, within 0.5 to 7 m beyond it, in bays). A headland (100, −62) and a ridge (78, −138) are cut out of the basin.
  - A channel runs from (22, −140) to the open sea at z ≈ −190.
- Beaches follow the distance to the shore: shoreface, berm, low dunes. The water is about 2 m deep 15 m out and 3.5 m in the middle of the basin, and deeper in the channel.
  - Water within 8 m of the rim of the square is held at SHELF_DEPTH, because the swell at the solver's rim needs it.
- The swell: the reef lets 14 % of the open sea's height into the basin (lagoon.ts `scene_shelter`). With the default swell the waves lap at the beach.
- The reef edge lies about 30 m out from the channel mouth and wanders 9 + 4 m (`lagoon_reefEdge`). The surf breaks hard and weak by stretches, in a band 5.5 to 10.5 m wide, with spent white water drifting over the reef flat; the gap at the pass is ragged. The pass fans out (width up to 3×) and shoals to 2 m across the reef flat, ending where the reef falls away, so no straight dark streak runs into the open sea.
  - The surf far out is drawn without the solver: foam from `scene_surf` in foam_at, and a crest lift in water_vertex.
  - Its sound is the open sea's at 35 % (`distantSurf`).
- Seams at the rim of the square: the sand beyond takes its wet and dry from its own height, not from the rim's cells (they drew a straight sheet of water where the beach crosses the rim); the solver's rim follows the swell only where there is sea; sand whose slope reaches into the edge of the wood is drawn as that edge (else a bright seam); the crowns' grid is turned off the axes (else steps along the straight rim).
- Land is drawn to the horizon (`reach` Infinity); beyond the far map's 1024 m the ground is evaluated per pixel again, but that is a thin band at the horizon.

## View, stones and sun

- The first view (lagoon.ts `view`, lagoonFlora.ts `HERO`): from the back of the beach behind the campfire, under two hand-placed palms at the left rim that lean out over the sand and hang their fronds into the top of the picture, ferns at their feet, the bay and the gap to the sea ahead. No marram on the trodden sand round the fire (Life.ts/scatter.wgsl `clearing`, 2.6 m).
- Stones (lagoon.ts `layout`) are placed by reading the settled sand along x.
  - A low group of reef boulders at the waterline right of the visitor (x 20–31).
  - Single stones in the shallows; one boulder (`boulder_whale`) at the back of the beach at (−26, 28.9).
  - 30-odd cobbles and pebbles along the waterline.
  - The heavy stone to drag, at (−11.4, 25.8).
- The sun of the place (`Scene.sky`, app/sun.ts `usePlace`, set once per page in main.ts): latitude 14°, noon at 12:30 by the clock, south at 161°. At 17:30 the sun stands about 15° up behind the left palms, over the bay. Lower (5.5° at 17:30) the bed got too little light and the basin turned olive; with the sun behind the visitor the wood at the back shades the whole beach.

## Plants

- The plants are grown offline: `node tools/assets/flora.mjs --treegen <TreeGen Studio checkout>` (needs `npm ci` in tools/assets once; about 25 s). It copies TreeGen Studio's sources (only read) into tools/assets/.cache, grows the species there in Node and fetches Poly Haven's fern_02 (CC0). Output:
  - public/assets/flora/: flora.bin.zst (all vertices and indices, 3.0 MB), leaves.ktx2 (BC7 array, coverage-preserving mips, 0.96 MB), bark.ktx2 and bark-normal.ktx2 (0.63 MB). About 4.4 MB more to load, only for the lagoon.
  - src/world/flora/manifest.json: per species its bounds, crown, look and the index ranges of four levels of detail.
  - Species and their roles: two coconut palms (13.5 m), tamanu (Beach Calophyllum, 11 m), sea hibiscus and sea grape (5 m), screw pine (3 m), beach morning glory (creeper), fern. Per plant: TreeGen detail factor per level, a bark triangle budget, leaf roughness, transmittance, `tone` (the palms are toned darker, they came out pale lime from above), sway of the crown.
- Where they stand: `Scene.flora` (types.ts) with lagoonFlora.ts. At load the ground is baked once (`scene_flora` in lagoon.wgsl: ground, distance to the shore, metres into the wood, where plants grow; 512² over 600 m) and the plants are dart-thrown on it, kind by kind with a fixed seed: 1945 plants.
  - Palms along the beaches at the edge of the wood, in groves (`groves`, 0.1 to 1 along the shore), leaning out towards the water (up to 0.4 rad); a few stand at the rim of the square, behind the visitor's beach. Tamanu make the wood behind them and come down to the edge of the wood where palms leave room; hibiscus, sea grape and screw pines make its edge. Sizes 0.55 to 1.3, most of middle size, so the far shore is mixed, not one even hedge. Creepers on the dunes in front, ferns in the shade near the visitor only.
  - The plants fill a band along the lagoon, the channel and the outer shore within about 250 m of the lagoon (`lagoon_planted`). Behind the band and further off a canopy stand-in (`scene_cover.w`) stays. The hand-over runs over 20 m (18 to 38 m into the wood), the plants thinning out as the canopy rises; the stand-in's leaves are 10 % darker. The ground under the plants is shaded (`cover.z`).
- Drawing (world/flora/Flora.ts, flora.wgsl, plant.wgsl): one storage buffer of packed vertices, instanced meshes per species, level and part (bark, leaves). Per frame on the CPU: frustum culling, level by distance over height with a dithered cross-fade. Leaves are alpha-tested, lit from both sides with transmission, crown self-shade and, beyond the shadow map, a stand-in for the neighbours' shade. Wind: TreeGen's sway and leaf flutter, driven by the scene's wind. Plants cast into both sun shadow cascades (raw pipelines, as Life) except the ground layer.
- Octahedral impostors for the farthest level (Impostors.ts, impostor.wgsl, as UE's ImpostorBaker and Fortnite's trees): per species 8×8 views over the upper hemisphere (hemi-octahedral), 128 texels each, baked at load on the GPU from level 2 at twice the size and filtered down (level 0's fine twigs would average into pale streaks). Three array textures of 1024² with mips: albedo and coverage, the normal in the frame's space with depth, leaf or bark. Coverage is averaged, not cut, and uncovered texels are filled from the coarser mips (push-pull), so mips and filtering bleed no black or white. About 12 MB GPU memory per species.
  - Drawn as one quad per plant facing the camera, blending the three nearest views with a parallax step on the stored depth; coverage dithered and resolved by TAA like the cross-fades; the normal's length after filtering widens the leaves' roughness (Toksvig), else the averaged normals glitter as white frost from above. Wind sways the quad as the crown.
  - Switch at 11 times the height (`SWITCH` in Flora.ts). Into the shadow cascades too: one quad facing the sun with a depth offset from the stored depth, dithered coverage.
  - Lab hook: `app.flora.force = 3` draws every plant at that level (`null` for the distance), to compare mesh and impostor from the same spot.
- Collision (Engine.obstacle, Physics.addObstacle, Flora.trunks, Camp.obstacles): trunks on the square and 1 m beyond as capsules along their lean from the foot to 60 % of the height (at most 3.2 m), radius by species; the fire's wood and the log to sit on too. 15 in the lagoon. A body may fall asleep against them.
- Quality: `Quality.flora` (detail factor for the level switch, shadows, share of ground plants): low 0.6 / no shadows / 40 %, medium 0.8 / 70 %, high 1, ultra 1.3.

## Camp and mood

Fire, lights of the night and voices are described as data in `Scene.mood` (types.ts), so the beach, without a mood, is unchanged.

- Campfire (world/camp/Camp.ts, camp.wgsl): on the dry upper beach left of the visitor (−25.5, 25.6), in a ring of 9 stones (laid out by lagoon.ts with its own seed, the other cobbles keep their places).
  - Wood as scans (catalogue.mjs SCANS, Poly Haven CC0, through the rock pipeline): `driftwood_log` (dead_tree_trunk_02, bleached: saturation 0.4, gain 2.3) to sit on; a teepee of seven pieces alternating `driftwood` (cut to firewood length, foot in the sand) and `branch_crooked` (dry_branches_medium_01 b); four spare pieces behind the ring. Placed by lagoon.ts `campWood()` as `kind: 'wood'` with a quaternion (`Placement.turn`) and `char`: rockMaterial.ts chars the upper ends (scorch, black coal with checks across and along the grain, a little ash on the tip), the amount in the instance's w as a negative number. `Scene.scans` names what only this place loads. Scans with open edges (dry_branches a and c, dead_quiver_branch_01) fail the pack and are not used.
  - The wood is solid (body pool, fixed: it casts shadows, the sand settles under it). Camp.ts draws the ash bed (charcoal middle, ragged rim into sooty sand, sunk into the sand) and adds the fire's collision.
  - Lit as the sun sinks from 24° to 14° (smoothstep, eased over 2 s), so it burns in the start view at 17:30; it burns through the night and is gone with the morning.
  - Its light: a point light in the frame (`frame_fire`, `frame_fireLight`) of about 2500 lm at 1900 K, flickering from three random walks (1.6 s, 0.35 s, 0.09 s), reach 16 m. `fire_light(p, n)` in common.wgsl, used by sand, solids, plants and life. On leaves it is shaded by the crown itself (`flora_fireShade`) and transmission is damped to 0.15, so crowns behind the fire do not glow. No shadows from it.
  - Flames, embers, sparks: sprites of pure light added to the opaque picture (One/One, alpha untouched, both sides drawn, no depth write), radiance in scene units: flames about 400 cd/m² at their heart, tongues a tenth. Real flames are brighter; the picture would only show them white. Flame radiance rises with daylight (`camp_daylit`), so they read by day too.
  - Flames are drawn after the water, with their own test against the opaque depth. Drawn before it, the water refracted and absorbed them (red first) and a green glow stood over the fire. The water mirrors them as a glitter (`ocean_glitterOf` with a body of half a metre).
  - `swash.advance()` runs Camp.update for the jump, so the fire burns in captures without `swash.play()`.
- Fireflies: 70 sprites at the back of the beach and the edge of the wood (none within 5 m of the fire), from sun −3° on, a cold yellow-green blink now and then.
- Plankton (water.wgsl, after dusk): blue points where water is stirred: foam, the swash at the shore, fast flow. It is measured against what the sky lights at the hour (`frame_mood().w`), so it stays a faint glow on a moonlit and a moonless night alike.
- Grade (post `grade`, applied in final.wgsl always, in the photo mode after its white balance): `Scene.mood.grade` gains of linear RGB, day [1.04, 1, 0.94], towards [1.15, 1.01, 0.82] as the sun sinks from 26° to 8°, back to neutral between 0° and −7° (Camp.grade). Stronger (tried [1.2, 1.02, 0.76]) turns the blue sky grey.
- Sound (audio/dsp/nature.ts, fields daylight, fauna, fire in the audio frame): the fire, placed in space (roar, about 18 crackles a second, pops, hisses; FIRE_LEVEL 0.12 at 1 m); by night 6 crickets, 2 trills, tree frogs and a chorus bed; by day doves and small birds; near the shore by its distance. Offline render (12 s, 48 kHz, RMS): beach −43.6 dBFS, night −39.7, by the fire −36.7 (peak −12). Audio thread 1.4 to 2.6 % load. The levels are set by measurement, not tuned by ear.

## Sky and haze

- Cumulus (sky.wgsl `sky_cumulus`, luts.wgsl `atm_cumulus`, `SceneMood.cumulus`, 0.72 in the lagoon): a layer from 0.9 to 2 km. Cells of four Worley octaves gathered into fields by a low fbm, with the cirrus field as a weather map for where clouds tower; heights from a square root of the coverage, flat bases; lit with three scattering octaves and a powder term (Frostbite, Horizon Zero Dawn). Marched in 12 steps with one look towards the light; a coarse pre-test of six samples skips clear sky. Drawn in the sky, its reflection map and before the sun disc.
- Haze seen from above: the haze before water, sand and plants takes the horizon colour at the same angle from the sun (common.wgsl `sky_hazed`), for the beach too. Taking it at the ray's own azimuth made every pixel in line with a low sun take the aureole, which drew a bright straight beam across the basin and out over the sea.

## Water mirror

- The water's mirror march (common.wgsl `screen_reflection`) starts further out for far water in a scene with cover and reaches the far shore across the basin; it ends above `SCENE_TOP` (26 m), where nothing stands.
- For near water that mirrors about as a level surface would, the march grows so that it reaches `SCENE_TOP` in its 26 steps. With a fixed 3 cm first step it ended after 600 times that, some 20 m out, and cut the mirrored wood off along a ragged edge of dark teeth (the start jitter decided whether it still reached the trees). Facets that the swash tilts towards the eye keep the short reach: their rays run along the water and would paint patches of the shallows with the far shore line.
- Behind what the picture shows, a place counts as a hit only where the ray enters a surface (thin layer after refining) or where the land is solid: far map ground and canopy, 5 m of undergrowth where it says trees, and the plants' crowns as domes in `FarMap.canopy` (512² r32float, written once by Flora). Counting every place within 0.35 + 0.35 t behind stretched crowns that a ray passed over down the water.
- Colour of the evening water at 17:30, mean sRGB: near water 118, 134, 128 (target 114, 136, 128), far water 87, 109, 91 (84, 97, 77 with the sun at 5.5° and the shorter mirror), sunlit sand 162, 143, 111 (target 180, 151, 129).

## Cost

All measured on an RTX 5090 (Chrome, D3D12). Method for frame cost: a render-only loop of 80 frames that waits for each frame on the GPU and takes the median of the profiler's raw frame times, with and without the plants; pictures through `swash.photo()` (page screenshots after manual renders come out white); live frames (rAF, simulation included) as a check. Per-shot GPU timings of `swash.photo()` are higher than frames (6.3 to 7.6 ms at 1080p high) and are not frame cost. The first view of a run is often an outlier (4.3 ms): measure after a warm-up view. Views: start 17.5 h, wood 12.5 h, air 17.5 h from 45 m, top 12.5 h from 330 m.

- Frame, 1080p high, before the impostors: render-only 1.9 to 2.9 ms; live 4.1 to 4.2 ms, of it about 1.4 ms simulation (sand 0.55, surf 0.44, water 0.30, the same as on the beach). The plants were 0.37 to 0.58 ms of it (10 to 20 %).
- Ground and far map: GPU 1.87 ms for the lagoon against 1.46 ms for the beach (1080p high, start view, before plants). Without the far map it was 2.56 ms (four evaluations of the shapes and crowns per pixel).
- Plants as meshes, 720p high: GPU 1.76 to 1.87 ms with plants against about 1.5 to 1.6 ms without; flora.shadow 0.09 to 0.11 ms; 0.6 M triangles in the wood, 1.2 M from the start view, 2.7 M in the overview from 45 m.
- Impostors, render-only before → after: start 2.58 → 2.52 ms (1.25 M → 0.31 M triangles), wood 1.98 → 2.00 (0.59 M → 0.57 M, all near), air 2.92 → 2.80 (1.73 M → 0.50 M), top 1.85 → 1.57 (1.27 M → 1 748). The plants alone: start 0.37 → 0.30 ms, air 0.57 → 0.46, top 0.58 → 0.31, wood 0.39 → 0.41. Triangles count for more on a mid-range card than on the 5090, so the gain there is likely larger.
- Wood view: the near trees' shadows (flora.shadow 0.46 ms), level 1 into the near cascade.
- Mood (fire light in the materials, plankton): at most about +0.3 ms at 720p high, within the noise of a shared machine.
- Scanned camp wood, clouds and far mirror, render-only, 1080p high: start 2.56 → 2.58 ms, night 2.56 → 2.66, sky 2.31 → 2.34, air 2.80 → 3.00 (the far mirror about 0.1 of it). The near-water mirror rule: 2.12–2.16 → 2.17 ms per shot at 720p high.
- Mid-range, estimated, not measured: an RTX 3060 has about a fifth of the 5090's memory bandwidth and an eighth of its arithmetic, so 5 to 7 times the time: from the frame before the impostors about 20 to 29 ms for the lagoon at 1080p high, 13 to 18 ms at medium (live 2.6 ms on the 5090), the beach at high about 18 to 25 ms. Auto quality picks a lower tier on slower GPUs.
- Loading: the lagoon loads 4.4 MB of flora on top of the beach (flora.bin.zst 3.0 MB, leaves 0.96 MB, bark 0.63 MB), plus its wood scans.

Shots: tools/shot.mjs with a script that sets time, haze and clouds, looks from a view and takes `swash.photo()` (day 12.5, evening 17.5, blue hour 18.5, night 22.5; views start, palms, the fire from the beach and from close by).

## Known limitations

- Plants:
  - The flowering crowns (cream) read as solid patches from above with impostors; the alpha-tested far meshes thinned them to specks. Likely cause: the bake samples the leaf maps at a finer mip than the far mesh did, so the flower cards keep their full coverage. Not visible from the ground.
  - From above at noon the canopy stand-in is still a little lighter and flatter than the plants in front of it.
  - No coconuts, fallen fronds or leaf litter on the ground under the wood; no flowers on the hibiscus.
  - The creepers are TreeGen's Beach Morning Glory, 0.2 m, as patches; in the start view they are barely seen.
  - The wood view's cost is the near trees' shadows; a cheaper shadow level or cached cascades would cut it.
- Rock: the headland has no exposed rock yet. `scene_cover.y` marks a rocky band on the east side, which is barely seen. Rock scans that suit it must avoid egg-shaped piles and thin cliffs.
- Mood:
  - The evening sky stays blue at 17:30 instead of pink and lilac, and the sand is less pink.
  - The upper sky has fewer clouds than intended.
  - The fire casts no shadows.
  - The grey strip along the waterline by day (read as lilac beside turquoise water and beige sand): measured neutral grey (about 160, 155, 147 beside dry sand 201, 185, 157), the wet sand mirroring the sky at a grazing view, as the shared sand model does on the beach too. A warmer wet sand would be a change to the sand model for both scenes.
  - The sound levels are measured, not listened to.
  - The far surf has no proper breaking shape and no spray.
- Not scene-specific yet: app/contracts.ts ISLAND_CENTRE and ISLAND_AXES, and ocean/SeaFloor.ts (lab only, still the cay). `sea_at`'s far depth is the beach's FAR_DEPTH.
- The water colour "Lagoon" (Water tab) shares its name with the place. The light preset once also called "Lagoon" is "Midday calm".
