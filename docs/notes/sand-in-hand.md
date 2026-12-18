# Sand in the hand: trickling, balls, building

Design and build notes for sand in the player's hand: dry sand that trickles, balls of damp sand, and damp sand firm enough to build with. Keys in square brackets refer to the sources in section 12. "Derived" means computed from the sources, not measured.

Sections 0 to 0g describe what was built, where it differs from the design, and what was measured. Sections 1 to 11 are the design. Where the two disagree, sections 0 to 0g describe the code.

## 0 Built: building and moisture in the beach

**Built:**
- Strength law (3.2) in `common.wgsl`, CPU copy in `src/sim/sand/law.ts`.
- Packing in the sign of `state.w`, wall foot in `ground.y`, rigid marker `sandsim_RIGID`, bank step 0.02 mm.
- Moisture band, moisture at depth, and drying (3.3).
- Patting by hand: every short click is a pat with the palm.
- Lump stamp (kind 8, `Sand.lump`). The balls (0b) build on it. With negative volume it cuts sand out.

**Differences from the design:**
- **Digging** loosens grown sand that it cuts only to w = 0.15, not 0.35. The wall of a hole is grown sand that the spade only scrapes. Otherwise a 40 cm hole would not stand upright.
- **Column rule:** applies only to loose sand (weighted with smoothstep(0, 0.6, w)). Grown and packed columns stand [PAK12].
- **Suction:** capillary rise into heaped sand (more than 6 cm above the undisturbed beach) runs at 0.015/s, not 1.4/s. A dry heap on damp ground stays dry.
- **Seepage face:** at the ground water the moisture band holds up to 0.9, not 0.70, so the seepage face looks as before.
- **Switches:** the `law` and `band` switches were not built. Comparisons were made against the code before the change.
- **Mound:** the mound stamp (kind 6) keeps its looseness and gets no packing field. Only the lump carries packing.

**Measured** (`lab.checks.structures(60)`, no waves; holes and towers about 0.6 m above the ground water):

| Structure | after 1 s | after 60 s |
|---|---|---|
| Hole 40 cm, grown | 46.6 cm deep | 46.6 cm, max. 85° |
| Hole 60 cm, grown | 66.6 cm deep | 66.6 cm |
| Tower 60 cm, patted (w −0.4) | 60 cm | 60 cm |
| Tower 60 cm, stamped | 60 cm | 60 cm |
| Tower 60 cm, grown | 48.9 cm | 46.3 cm (Culmann: upright up to 45 cm) |
| Tower 30 cm, dry | 12 cm, 34° | 12 cm |

- **Patting:** a loose damp heap has w = −0.01 / −0.15 / −0.24 / −0.29 after 1 / 2 / 3 / 4 pats.
- **Moisture at depth:** dug 8 cm deep, 0.80 / 0.46 / 0.10 at 0.25 / 0.51 / 0.9 m above the ground water, matching the curve. The untouched surface 0.84 m above the ground water has 0.008.
- **New law against the old one** (`slopes(4)`): under water nothing changes (34.6° vs. 34.5°). Damp holes and loose damp heaps stand steeper (heap flank 56° vs. 31°).
- **Near the waterline:** the heap drains and then also stands steep (57° vs. 31°); the hole wall stands at 42° vs. 30°.
- **"Dry" probe:** it lies 0.5 m above the sea and is now inside the wider moisture band (moisture 0.48).

## 0b Built: balls of sand in the hand

Section 0f later replaced placed, sticking and thrown balls with sand that spreads out. This section describes the ball system as first built.

**Built** (`src/physics/SandBalls.ts`, `src/app/controls/Hands.ts`, `Grip.ts`, `sandballs.ts`, laws in `src/sim/sand/law.ts`):
- **Forming and growing:** press and hold still on damp sand (moisture ≥ 0.08). After 0.38 s a ball of 2.5 cm lies in the hand. While pressing, it grows by 2.4 cm/s up to 12 cm and takes its sand from the spot where it was formed. On release it snaps to the nearest of 12 sizes. Dry sand gives no ball.
- **Holding:** the ball floats in front of the viewer next to the pointer, like a held stone, at most 1.1 m from the eye and never inside the sand. (Earlier it sat in the lower right of the screen.)
- **Size:** mouse wheel, `]` and `−`, D-pad up/down, or two fingers. Each notch changes one size. Larger takes damp sand from the spot pointed at; without such a spot the pointer shakes. Smaller drops crumbs.
- **Placing:** a short click places the ball in 0.3 s where the pointer points, with an imprint of 0.15·r. With Alt (gamepad LT) it is set into the sand at once.
- **Resting:** a placed ball sticks: it does not roll or slide (`Engine.stick`), does not dry and has no timer. It falls apart at once on an impact above 1.2 m/s; if it moves faster than 0.35 m/s for 0.1 s (from its first second on); after 1.5 s more than 20 % under water; or on sand wetter than 0.9. A long press on it takes it back into the hand.
- **Setting in:** happens when a new ball is placed touching it; on a pat within 1.3·r (every press of the hand starts with a pat; a click on the ball itself pats it firm, packing 1); on Alt + click; or to the oldest ball once more than 24 lie. The ball squashes for 0.12 s and becomes a lump.
- **Throwing and landing:** release with a swing, press longer, or press G. On sand below 0.9 m/s it stays where it lands. Up to `splashSpeed` (hand ball 4.0 m/s) it becomes a flattened lump drawn out in the direction of flight. Above that it falls apart into a flat mound. On rock it bursts above `rockSpeed` (loose 1.5, hand 2.6, patted 3.4 m/s). A ball that comes to rest by itself then lies as if placed.
- **Limits:** 12 flying or breaking balls, 24 placed, 96 bodies.

**Differences from the design:**
- **The lump fills up instead of adding on.** The lump stamp (kind 8) used to add its half ellipsoid on top of the ground. Lumps set close together summed to spikes: walls like teeth, towers like cones. Now it fills the ground only up to the cap of the pressed ball, like balls that press against each other instead of growing through each other. The touch pass on the GPU finds the cap height by bisection over 16 × 16 samples of the footprint, so that exactly the volume of the ball goes in (`sandsim_lumpLevel` in grid.wgsl, `feel.w`). Cutting out (negative volume) is unchanged. For this, `sandsim_opDelta` and `sandsim_opCell` take the height before the tools as an argument.
- **Round cap:** since the lump fills up, its cap has the curvature of the ball (radius r), and the volume match sets the height. On open sand the lump is as wide as the ball (r) and about 1.67·r high; on another ball it is 0.95·r wide. The design's half ellipsoid of 1.1·r × 1.65·r remains only for the flattened landing. With the elongated ellipsoid, towers looked pointed from a distance.
- **Ball against ball:** placed beside a resting ball, the new one is pushed a quarter into it (centre distance 1.75·r) so that a wall grows together.
- **Lump in the direction of flight:** the lump stamp can be stretched in one direction (`heading`, `stretch`) for the flattened landing.
- **Hold point:** 0.26 rad down and 0.30 rad right, not 0.14 and 0.10. With the design values the ball sat right next to the target point and hid it.
- **Click on a resting ball** pats it firm and sets it in; holding picks it up. The design left this open.
- **Handful:** dry sand gave no handful yet; the hand stayed empty (built later, see 0c).

**Measured** (app, 1280 × 720):
- Visible after 0.38 s, growth 2.43 cm/s, placing 0.30 s. A placed ball is unchanged in the same place after 10 s.
- Tower of three 7.8 cm balls, top one patted: 31.1 cm after 1 s and after 60 s (34.9 cm with the elongated ellipsoid, but with a pointed top). Tower built in play (7.5 cm balls): 30.4 cm after 3 s, 29.6 cm after 60 s. Wall of 7.5 cm balls: crest 19–23 cm, no spikes.
- A 2.0 l ball set in, with its hollow: balance −0.068 l (3.4 %). `lab/sandsim/steps/relief.mjs`: lump 1.489 of 1.5 l (before 1.5); all cases pass. `checks.structures(60)` unchanged.
- Dropped from 3 cm: stays. From 0.2 m (2 m/s): flattened lump, 7.7 cm high. From 1.2 m and at 6 m/s: flat mound (5.5–5.7 cm).
- Controls tests (`lab/controls/?test`) pass.

**Open at that point:**
- Trickling and the handful of dry sand (0c).
- Bursting on rock and falling apart under water are built but not measured in a run (H3, H4).
- Sounds `pat` and `trickle`. Patting used the hand's scrape sound for now.
- Look of packed sand (less glitter) and grain on steep walls. On vertical walls the grain texture is stretched.
- Footsteps that trample structures.
- GPU time under full load (T1). Measured so far only in the sand lab (2048, waves, 300 steps): the sand pass takes 0.44 ms median instead of 0.39 ms; the fine relief stays at 0.046 ms.

## 0c Built: trickling, look and sound

**Built** (`src/physics/SandBalls.ts`, `Hands.ts`, `Strokes.ts`, laws in `src/sim/sand/law.ts`, look in `src/shaders/sand.wgsl` and `src/render/sandball/`, sound in `src/audio/dsp/events.ts`):
- **Handful:** on dry sand (moisture below 0.08) the hand takes a handful instead of a ball. It floats at the pointer like the ball, as a loose cone of grains (0d). While pressing, it fills at 0.45 l/s up to 0.3 l and takes the sand from the spot. The mouse wheel does nothing; the hand shakes.
- **Running out:** carried, the closed hand keeps everything. Nothing runs out while carrying; sand behaves like sand only once dropped or thrown. (Earlier, 77 g/s ran out of the closed hand.) Opened with Alt or LT it runs out at 222 g/s (Beverloo, `outflow` in law.ts). The sand falls as a thin stream of grains and small clumps and lands ballistically, 15 times per second as a mound stamp. When the handful is empty, the hand is empty, without shaking.
- **Pouring out:** a click moves the hand in 0.3 s to 14 cm above the target, opens it and pours everything there.
- **Throwing:** in flight it loses up to 90 % as a dust cloud, at rate 6/s. The dust settles 0.6 s later as a thin layer (radius 0.3 m) below the point where it left. The rest lands as a flat heap, even when it lands slowly. The rim of the break-up counts only this rest. (Replaced in 0f.)
- **Shovel and pouring:** the shovel takes the moisture of the cut (moisture at depth, 3.3). Below 0.08 the scoop flies as a cloud instead of a ball. The pour tool shows a stream of grains every frame instead of small puffs every 0.3 s. Narrow, downward bursts of sand are drawn by the spray without dust trails (`splash.ts`).
- **Rolling grains:** where the stream lands, each stamp sends two grains down the flank at 0.25–0.55 m/s.
- **Look:** packed sand (w below −0.05) loses its ripples, the fine relief gets smoother (×0.45), glitter drops to 25 %, and flat hand prints (10 × 8 cm, 0.4–0.7 mm deep) show the patting. Steep faces get an additional side projection from 35° and only the side projection from 56°, blended along x and z; the grain normals are rotated into the wall plane. Balls have their crumbs and grains sized in metres instead of ball radii, so they show the beach's grain at any size.
- **Sound:** `pat` (a flat slap with a dull tone, fuller when damp) for every press of the hand on sand and for patting a ball firm. `trickle` (soft noise with single grains), 15 pieces per second that merge into a stream.

**Differences from the design:**
- **Stamp radius:** the stream lands with a 7 cm radius instead of 1.5 cm. The main grid has 3.5 cm cells; the cone forms by sliding anyway.
- **Rolling grains** are emitted by the CPU from the stream, not from `sand.hidden.g` on the GPU. Where a slope slides without the hand, no grains roll.
- **Hysteresis 34°/32°:** not built as such. Dry grown sand stands up to 34° as before, freshly poured (loose) sand up to 31.3°.
- **Hand pointer:** with a handful in the hand it shows "pour out", but before pressing it does not yet show whether a press gives a ball or a handful.
- **Pat marks** are a pattern in the shading, not height in the fine relief.

**Measured** (app, 1280 × 720):
- Handful visible after 0.38 s, full (0.30 l) after 1.0 s. Outflow 76.7 g/s closed (before the closed hand was sealed, see above) and 221.7 g/s open. Open, empty after another 0.67 s; the hand is then empty and does not shake.
- Two handfuls (0.6 l) poured at one spot: cone 5.6–6.0 cm high, flanks 31° median, at most 32.5–33.5°. The stamps add exactly 0.600 l and the hollows remove 0.600 l; the main grid then measures 0.65 l within 28 cm (open issue).
- Thrown at 6 m/s: 90 % is lost in flight as dust.
- `lab/audio/check.mjs`: trickle at 15 pieces per second peaks at −20.6 dBFS, pulsing at 15 Hz is 7 % of the level, no clicks. Pat peaks at −20.8 dBFS; its onset measures 7.3, like other impacts (step 6.8, ball 7.9, dig 9.1).
- Controls tests (`lab/controls/?test`) pass.

**Open:**
- Excess volume of the cone in the main grid (9 %), although the stamps are exact.
- Bursting on rock and falling apart under water (H3, H4), footsteps on structures, timing run T1, sound `mould` and the sand mould.

## 0d Polish

- **Jagged wall foot:** not caused by moisture. The mesh meets the surface only at its vertices (2.5 cm). Above the foot of a wall a triangle is therefore a chord whose lower part hangs over the ground in front. Shaded there, it got the light, shadow, ripples and colour of the ground, in jags as wide as the triangles. Now `bed_onSurface` (`src/render/materials/sand.wgsl`) finds the point of the wall at the pixel's height and shades there, except where the surface below is closer. Mesh and water draw the sand as a B-spline, the same as the shading (`bed_shape`).
- **Brown belt on towers:** the fine relief on walls is the tower's sharpening, not water. The moisture boost from the relief therefore applies only on flat sand (`sand_surface`), and so do ripples. The sand's shadow caster (7 cm grid) sat one cell in front of the wall at the foot of sharp towers. It now takes the lowest height of a cell and its neighbours; the self-shadow near the eye is drawn by `bed_sunShadow` anyway.
- **Handful:** its own model instead of the cracked ball: a cone at the angle of repose (32°) with a round tip, a wavy rim and runnels on the flanks, with grains and streaks instead of crumbs (`sandball_heap`, later replaced, see 0f). It stands upright and shrinks evenly as it runs out.
- **Dust cloud:** the dust of a breaking handful is no longer a puff of lit sheets but a thin, sand-coloured veil (tinted mist, 1–4 plumes per throw, longer in the air). The shovel and other dry impacts still draw the dust sheets.
- **Open:** right at the foot the edge of the mesh triangles stays visible as a fine staircase; the 2.5 cm mesh sets the outline.

## 0e Digging and walls

Problems addressed: digging on made the rims grow instead of the hole, and the thrown sand balls got in the way. Also needed: a wall tool. Hold and drag, and sand walls pop up along the line.

**Precedents:** in games with diggable terrain a spade cut makes a hollow that gets deeper and wider with each cut. The spoil lands as a heap beside it or in the inventory, never as a rampart around the hole. Tiny Glade draws walls by click and drag along a line.

**Digging (kind 0, `sandsim_DIG`; `sandsim_bowl` in `shapes.wgsl`, `sandsim_digLevel` in `grid.wgsl`):**
- **Volume instead of depth:** the spade takes `digVolume` = strength · 1.5 · r² m³/s (`law.ts`). At full strength and r = 0.2 m that is 25 l/s.
- **Bowl:** a slightly domed floor of 0.55·r and walls at 1:2 (63°). Its rim wobbles a little so the hole is not a turned cone. (Later the walls follow the strength of the sand, and the spade digs no deeper than its reach allows, see 0g.)
- **Level:** the touch pass finds the bowl's level by bisection over 32 × 32 cells of the main grid (`textureLoad` at cell centres, three passes with a shrinking window). Exactly the requested volume comes out. A deeper hole is therefore also wider.
- **No ring:** the ring of spoil around the hole (`sandsim_digProfile`) is gone, as are the thrown sand balls (`SandBalls.dig`, `throwSand`).
- **Spoil disappears:** `Strokes.ts` used to throw the spoil every 0.5 s onto a heap to the right of the hole (`Sand.mound`). The heaps got in the way while digging, so the spoil is now removed and only the hole remains. Each cut is still heard and felt every 0.5 s, but nothing flies or lands.
- **Earlier bisection:** it read bilinearly filtered samples. These fill the corner between floor and steep wall, so after 90 steps only 46 % of the volume came out.

**Pouring (`sandsim_pile` in `shapes.wgsl`, `sandsim_pourLevel` in `grid.wgsl`):**
- **Cause of the spikes:** the old profile laid down (1 − r²)² at 0.42 m/s in the middle, faster than sliding could spread it. Freshly poured damp sand also has 0.3 kPa cohesion and stands upright up to about 13 cm by Culmann. A narrow tower was left in the middle (26 cm high in the test).
- **Precedent:** in real heaps and in terrain simulations (talus angle in Musgrave 1989, "Virtual Sandbox" by Onoue and Nishita 2003, sandpile automata) each grain rolls down the flank until it rests. A heap therefore grows as a cone at the angle of repose, and its flanks get wider, not steeper.
- **Solution:** as with the spade, volume counts (`pourVolume` = strength · π/3 · r² m³/s, the same amount as before). The touch pass finds by bisection the tip height of a cone that holds exactly this volume above the ground. The ground is filled up to this cone. Sand that trickles onto a heap spreads as a thin layer over the flanks; sand that trickles into a hole fills the hole first.
- **Shape:** a hyperboloid, `pourSlope · (√(d² + e²) − e)` with e = 0.6·r (`sandsim_POUR_ROUND`). The tip is round over the width of the stream. The outline wobbles like the hole's.
- **Angle:** dry 31° (just below the slide angle of loose sand), damp 42°, soaked half of that (`pourSlope` in `law.ts`, `sandsim_pourSlope` in `shapes.wgsl`).
- **Result:** after 2.5 s of pouring on damp sand there used to be a 26 cm spike; now there is an 11 cm round cone.
- **Shift:** with the pour tool, Shift now removes sand, as the hint and pointer already said. Before, it kept pouring with Shift.

**Brush size:** for shovel, pour, stick and wall the mouse wheel changes the size whenever the tool's ring lies on sand; no press is needed. Painting and sculpting programs do the same with the wheel or `[` and `]`. Pointing at sky, stone or distance, the wheel zooms as with all other tools. The keys `+` and `−` (on US keyboards also `[` and `]`) always work. The first time each of these tools is picked, a line explains this.

**Wall (tool 7, `Strokes.build`):**
- **Drag:** hold and drag. Every 0.9·r of travel a wall piece of lumps (kind 8) pops up. The piece is stretched along the line, rises in three pushes over 0.1 s, and makes a sound (`pat`) and a little sand in the air.
- **Size:** the wall is 1.5 times its thickness 2r high, so 3r (`WALL_HEIGHT`). Its sand has packing 0.6 (`WALL_PACKING`) and moisture at least 0.3 (`WALL_MOISTURE`), so that it stands.
- **Dragging over it:** the lump fills up to its cap. Dragged over again, the wall gets higher, and crossings do not get double height.
- **Thickness:** the mouse wheel makes the wall thicker or thinner (3.5–16 cm radius).
- **Material:** the wall is real building sand. It can be patted firm and dug away, and the waves wash it off.
- **Source of the sand:** sand is added as with pouring, not taken from a trench beside it.

**Measured:**
- **App, damp sand, r = 0.2 m** (while the spoil still went onto a heap):

  | Time | Depth | Width | Heap |
  |---|---|---|---|
  | 1 s | 26 cm | ~40 cm | 9 cm |
  | 2.5 s | 42 cm | | 20 cm |
  | 5 s | 56 cm | ~70 cm | 36 cm (88 l), 0.8–0.9 m from the hole's centre |

  The rim on the other side stays unchanged. With the old digging the hole stayed at 43–45 cm after 1 s, narrow, with a ring of +3 to +9 cm and balls of +7 to +14 cm beside it.
- **Lab, one spade stroke in place:**

  | Steps | Volume (requested) |
  |---|---|
  | 1 | −0.27 l (−0.269) |
  | 30 | −8.7 l (−8.06) |
  | 90 | −26.6 l (−24.2) |

  Before switching to cell centres, 46 % came out after 90 steps.
- **`checks.structures(60)`:** unchanged (holes 46.6 / 66.6 cm, towers 59.7 cm, grown tower 46.2 cm, patting −0.01 / −0.15 / −0.24 / −0.29).
- **Controls tests:** new are "spoil onto a heap" and "wall". All pass except two bucket tests that failed before the change as well.

**Open:**
- **Excess volume on long cuts:** the main grid takes up to 10 % more than requested when digging long in one place.
- **Shadow in deep holes:** jagged dark patches lie on the floor of deep holes, probably from the sand's shadow caster (7 cm grid, see 0d). This existed before.

## 0g Deep pits

Problem: a visitor who kept on digging in one place got a shaft several metres deep with upright walls, water at the bottom, the sand texture and blades of grass drawn down its walls.

**Cause** (measured in the sand lab with `lab.checks.pit()`, and in the app with the spade pressed again and again for 40 s):
- **The arm's limit is per stroke.** `Strokes.ts` ends a stroke about a metre below where it began, but every new press began at the bottom of the hole. A hole had no depth limit at all.
- **The spade took its volume from a fixed reach.** It cuts 1.5 r² m³ per second of strength (157 l/s with the largest spade), but only within 1.2·r + 0.65 m of the stroke. Once the bowl was as wide as that reach, every further step cut an upright ring at its edge, deeper with every step and faster than sand slides. With the largest spade the hole was 2.3 m deep after 40 s, 1.7 m wide at half depth, its bottom 1.1 m below the ground water.
- **Cut sand below the ground water stayed damp.** `bare` capped the moisture of a cut at 0.8, also below the ground water, so the sand there kept its cohesion and stood at 55 to 63 degrees where saturated sand with water seeping out of it runs.
- **Seagrass grew in the pit.** Meadows grow wherever the bed lies 0.6 m and more below the calm sea, so they sprouted at the bottom of a deep pit on the beach; their leaves lie on the sand and so climbed its walls. Those were the drawn-out blades.

**Precedents:** terrain tools and games that let you dig keep loose material at or below its talus angle and move whatever stands steeper (thermal erosion, Musgrave et al. 1989; Benes and Forsbach 2001; the sand of From Dust), and give the diggable layer a finite depth, often a hard floor below it (layered terrain, Benes and Forsbach 2001; bedrock in voxel games). Steep faces are textured from the side (triplanar mapping), as `sand.wgsl` already does from 35 degrees. A hard floor would be a clamp here; the beach has a natural one in its ground water: below it the sand is saturated, water seeps out of every cut and the walls flow in as fast as one digs. People who dig at the beach meet exactly that, and a hole that should go deeper has to get wider.

**Built:**
- **Walls as steep as the sand stands** (`sandsim_bowl` in `shapes.wgsl`, `touch` in `grid.wgsl`): the spade's bowl takes the slope of the damp sand it lays bare from the strength law (Culmann for a wall as high as the hole is deep, at most 63° as before), and below the ground water the slope of saturated sand, 17° (`sandsim_DIG_SOAKED`). A hole that reaches the ground water widens into a wet, flat floor. The dish of the floor no longer grows beyond the spade's radius; it used to steepen the walls toward the edge of the reach to 70° and more.
- **Only what lies within reach** (`sandsim_digLevel`): the bottom lies no deeper than where the bowl meets the ground along the edge of the reach, on the mean over that ring. Below that the spade comes up with less than its volume: the walls cave in as fast as it digs. To go deeper the hole has to get wider.
- **Saturated below the ground water** (`sandsim_bare`, `bare` in `law.ts`): a cut more than a few centimetres below the ground water lays bare soaked sand (1), which slides as the strength law says. The capillary fringe just above it stays damp (0.8): its water hangs under suction and holds the grains.
- **Plants root in the sand** (`scatter_rooted` in `src/world/life/scatter.wgsl`): seagrass and marram stand only where the sand lies no more than 12 to 30 cm below the undisturbed beach (`Sand.origin`). Where it is dug away, they went with it.

**Measured** (`lab.checks.pit(40)`, no waves; depth below the rim / bottom below the ground water / width at half depth, cm; slopes p90, degrees):

| Case | Before | After |
|---|---|---|
| upper beach, spade 0.17 m | 98 / 17 / 89, 62° | 85 / 6 / 91, 63° |
| upper beach, spade 0.5 m | 234 / 111 / 169, 65° | 120 / 28 / 261, 67° |
| near the sea, spade 0.17 m | 97 / 58 / 98, 55° | 47 / 18 / 148, 55° |
| near the sea, spade 0.5 m | 220 / 138 / 142, 67° | 97 / 47 / 277, 66° |

- **App** (quality medium, largest spade pressed again and again for 40 s, 92 cm above the sea): before a 2.1 m pit, its bottom 1.2 m below the sea, walls p90 63°; after a crater 1.2 m deep and about 3 m wide, steep damp walls above a flat wet floor at the ground water. Beside the boulders near the water (32 cm above the sea): before 1.05 m deep with a pool, after a wet hollow 34 cm deep.
- **Unchanged:** `lab/sandsim/steps/relief.mjs` holds all claims. `checks.tools()`: dig −18.9 / −17.2 % against −18.4 / −18.1 % before (the excess of long cuts in 0e). `checks.structures(30)`: as before except the 60 cm hole, 63.2 instead of 66.6 cm deep: its bottom reaches the ground water and now slides a little.

## 0f Sand spreads out instead of balls

Design change: no more solid sand balls. Released sand fans out and looks like sand. This replaces parts of 0b (placed, sticking and thrown balls).

- **Precedent:** games and film separate what lies from what flies: a height field plus particles with mass bookkeeping (From Dust, Spintires, Niagara). What the hand releases becomes particles that each carry their volume and return it exactly on landing.
- **In the hand:** the handful is no longer a body but grains (`SPRAY_HEAP`; precedents Journey and Pixar's multi-scale sand: single grains up close, dense surfaces of grains further away). Carried, it is a loose ball of grains that keep churning. The principle follows From Dust (roughly a ball, but not a solid lump); the look stays this project's own. A first version, a mound in the cupped hand, read in shadow as a disc with a dark brim.
  - `SandBalls` sends a `heap` request with `held` every frame (`lumpBurst`). The spray kernels turn it into 250–3000 particles that live for exactly one frame, placed on an uneven ellipsoid with the volume of the handful, 0.9 as high as wide (damp 0.95), centred in the body whose shadow it casts. Each particle draws its place from seed and index.
  - Carried, it also turns about the vertical over time and bobs a little: dry 0.55–1.65 rad/s, damp 0.15–0.45 rad/s, single grains 1.6 times as fast. The dents stay in place; the grains move through them.
  - Patches lie at 0.96–1.08 of the radius, single grains up to 1.3 (damp 1.08), so the outline is loose. A falling damp lump is the same ball without the turning.
  - 65–70 % are surface patches, drawn as pixel-sized grains like the sheaves; the rest are single grains, damp ones crumbs up to 5 mm. Back-facing particles are dropped because the spray is drawn unsorted.
  - Light: each patch takes, per pixel, the ellipsoid normal where the view ray hits it (each patch knows its position on it), so no facets show. Each grain has its own tone even at full cover (0.78–1.28, 7 % each of dark and light mineral grains, some warmer or greyer); gaps are a little darker. Light wraps a little around the grains (wrap 0.35), so the shadow edge is soft. From below, the sand underneath lights the ball; in shadow only with sky light, otherwise an orange rim appeared. The Rapier body still casts the shadow; the grains look for the sun 0.3 m outside so the ball does not shadow itself.
  - `sandball.wgsl` and the heap's SolidSet are gone.
  - Carried, the handful loses nothing. Previously dry sand ran out of the closed hand and damp sand dropped crumbs while held. Both are gone; only the opened hand lets dry sand run, and throwing still fans it out.
- **Release and throw** (`src/physics/SandFlight.ts`): the handful splits into 6–20 parts (~12 cm³ each). Thrown, they fan out sideways (dry ±0.5 rad, damp ±0.25) and differ in speed (up to 45 %, damp 25 %), so the fanning is visible from 2–4 m. Dropped, dry sand runs out of the hand as a stream over 0.35 s, damp sand comes loose in clumps within 0.12 s; thrown, everything leaves the hand in 0.1 s. Sand already running from the fingers at release lands too (`dropRunning`). Each part flies on the CPU with gravity, wind and the drag of its grains (the same law as `spray_drag`). Where it lands, `Sand.mound` lays down exactly its volume, drawn out in the direction of flight. In water it sinks to the bottom; on a stone it slides to the stone's foot. Balance in all runs: held = landed (362.3 cm³).
- **Look** (`SPRAY_SHEAF` in `src/render/spray`): each part is a sheaf of grain clouds (dry 30 %, damp 12 %) and single grains or crumbs (damp, a third of them 4–11 mm). The optical depth of a cloud follows from the area its grains cover (`spray_sheaf_depth`) and falls off softly toward the edge, stronger where the veil texture shows clumps. It is drawn not as a surface but as pixel-sized grains: screen cells of 1.8 px (damp 3.6 px, stretched along the motion) are each occupied with probability 1 − exp(−depth) (`spray_speck`), and the grain grows with cover. The cloud thus dissolves into single grains at its edge and in thin spots, without streaks, and dense cores stay grainy. Lit like grains (`spray_grain_light`), each with its own tone; thin spots light up against the sun.
- **Placing damp sand:** a click still presses the damp handful down as a lump (`Sand.lump`), so towers and walls stay buildable. Resting balls no longer exist.
- **Shovel:** the spoil flies as the same sheaf. The volume bookkeeping in `Strokes.ts` stays; the dust sheets (`SPRAY_DUST`) and clods (`SPRAY_CLOD`) are gone. Previously a thrown dry handful scattered up to 90 % of its sand along its path as thin, invisible dust (`dusting`). Now everything lies where the parts land.
- **Cost:** no measurable difference. RTX 5090, quality=medium, median over 45 frames during flight: the GPU frame is 1.9–2.2 ms before and after, `spray.sim` + `spray.draw` about 0.03 ms. No new pipelines; the sheaf is a branch of the existing spray kernels. Close throws (a handful every 8 frames 0.9 m in front of the camera, up to 15 000 particles, clouds over a third of the screen), median/max over 60 frames: quality=low `spray.draw` 0.014/0.022 ms dry, 0.018/0.022 ms damp, GPU frame 1.16–1.26 ms (without throw 1.31); quality=medium `spray.draw` 0.016/0.030 and 0.019/0.021 ms, GPU frame 1.9–2.1 ms (without throw 2.1). On a mid-range card (about a sixth to an eighth of the 5090) that is under 0.25 ms.
- **Measurement error, lagoon dry:** there the balance shows 281–298 cm³ landed against 268 cm³ held, the same before and after the change. Probably the measurement counts sand that ran from the hand earlier while held and only lands now. Beach and damp sand match exactly.
- **Dropping damp sand:** a damp handful that is only released (held long, little swing) leaves the hand as one lump. It breaks at once into 4–10 small chunks of different sizes (~35 cm³ each, 0.45–1 times as high as wide, with dents and three fracture faces). They drift apart at 0.12–0.35 m/s. Falling, they keep breaking: every 0.05–0.12 s each chunk sheds one of its parts (~8 cm³; a lump is split into up to 48 parts instead of 20) as a crumb sheaf that jumps off at 0.15–0.4 m/s and takes its volume along, or it splits in two (35 %). From one metre, a few small chunks arrive in a rain of crumbs. Fine crumbs also fall as visuals only (`SPRAY_SAND`). Where a chunk hits, crumbs splash. A chunk is drawn as a grain clump (`lumpBurst`) at the centroid of its parts, sized to their volume, so it visibly shrinks. Earlier versions dropped the handful as a 25 cm sausage, then as three round lumps.
- **Shadows of falling crumbs:** sheaf shadows used to be multiplied per sheaf; the many small crumb sheaves of a breaking lump stacked up to black. Now each sheaf writes only its transmittance into its own shadow map (`r8unorm`, multiplied, pass `spray.shade`), and one full-screen pass darkens the scene once, at most down to sky light (`spray_shadow_fs`). Many sheaves never cast more than one full shadow.
- **Crumbs instead of veils:** crumb sheaves shed by a chunk have no grain clouds, only single crumbs, because clouds are stretched along their path and read as dust. Motion blur stretches damp crumbs (`SPRAY_SAND`) by at most their radius, like the chunk itself; before, they became up to 40 px long and translucent. Dry grains keep their streaks. A chunk first sheds or splits and is only then drawn at the centroid of its remaining parts.
- **Bug found:** `castBody` hit the handful's own just-released body (Rapier knows it until the next step), so since the first version all parts "landed" at once below the hand. The GPU sheaves flew on independently and hid this. `castBody` now skips the body it is given and also the one the hand is carrying.
- **Screen-door pattern at quality=low:** the grain cells (`spray_specks`) are rotated per particle, each grain sits at a random place in its cell and has its own size; tone changes lie on round grains instead of square cells; stretching is limited to 2×.
- **Cost of these changes** (RTX 5090, median/max over 45 frames while holding): quality=high damp 3.22/3.68 ms (before 3.33/4.14), lagoon dry 4.01/4.62 (before 4.00/4.47); quality=low damp 1.19/1.39 (before 1.19/1.44). Close throw at low 1.13–1.23 ms (before 1.17–1.26). No measurable difference.

## 1 Goal

Three parts: sand that trickles like real sand; a ball of varying size in the hand that can be placed or thrown; and medium-wet sand firm enough to build with. In the hand it should feel like this:

1. **Dry sand trickles.** It cannot be pressed into a ball. A handful runs out between the fingers as a thin stream that breaks into small clumps as it falls and piles a cone of 30–34° below. Dry slopes fail above 34° and come to rest at 32°, with grains rolling down.
2. **A ball in the hand.** On damp sand the hand forms a ball that grows while pressing (radius 2.5–12 cm). It floats visibly at the pointer, and its size can be changed afterwards. A short click places it exactly where the pointer points, and it stays there. Thrown with a swing it falls apart into a flat mound. Dropped gently it flattens; on rock it bursts depending on its strength.
3. **Medium-wet sand carries structures.** Damp sand holds vertical walls, the higher the firmer it is packed. This gives holes with vertical walls, walls of stacked balls, patted mounds and, optionally, towers from a bucket. Dry sand collapses to the angle of repose; sand under water flows apart.

**Principle.** What lies permanently lives in the existing GPU height field; there is no new sand texture.
- Packing is stored in the sign of `state.w`, the foot of a wall in `ground.y`, and strength follows Culmann's slope formula.
- Balls are Rapier bodies while held, thrown or lying free. Built into a structure, they become a lump in the height field.
- Grains are spray particles; their mass lands through mound stamps.

## 2 Starting point

State of the code before this work:
- Height field 2048² with 3.516 cm cells. Fine relief with 5.86 mm texels in a 24 m window. State rgba16f with moisture, film, ripples and looseness.
- Strength: `crit = mix(0.675, wet, soaked)·(1 − 0.1·loose) + 8·hold²`. `hold` was clipped from 0.17–0.25 m of relief (`common.wgsl`). Damp walls could hardly get higher than 20 cm, however firm the sand.
- Capillary fringe `0.9·(1 − smoothstep(0.015, 0.23…0.28 m, height))` (`grid.wgsl`): 0.64 at 0.1 m above the ground water, dry from 0.3 m. Measured values there are 1.00 and 0.72 [HAL23].
- Sand balls (`src/physics/SandBalls.ts`) came in 6 sizes from 4.5 to 11 cm. A resting ball slumped after 0.8–3 s. Dry sand also became a ball, and size followed only the tool size.

## 3 Physics

### 3.1 Dry sand

| Quantity | Value | Source |
|---|---|---|
| Angle of repose, dry | failure 34°, rest 32°, gap from under 1° to 5° | [PEL15], [WIKI] |
| Wet / water-filled | 45° / 15–30° | [WIKI] |
| Speed of sliding layers (BCRE, Γ0 = √(g/d) ≈ 180/s) | 1 / 3 / 5 mm thick: 0.13 / 0.39 / 0.65 m/s | [ARD02], derived |
| Outflow (Beverloo) | W = C·ρb·√g·(D − k·d)^2.5 with C 0.58, k 2.9, ρb 1500 kg/m³, d 0.3 mm | [MAN07] |
| Falling stream | breaks into compact clumps | [ROY09] |
| Cone of 0.5 l at 32° | r = (3V/(π·tan θ))^(1/3) = 9.2 cm, height 5.7 cm | derived |

| Gap D | 12 mm | 16 mm (hand closed) | 20 mm | 24 mm (hand open) |
|---|---|---|---|---|
| Outflow | 36 g/s | 77 g/s | 138 g/s | 222 g/s |

A full handful (0.3 l, 0.45 kg) runs out in 5.8 s through a closed hand and in 2.0 s through an open one. (As built, the closed hand holds everything, see 0c.)

**Why damp sand does not trickle.** The liquid bridge between two grains (≈ 2πrγ) is about 185 times stronger than the grain's weight at 0.15 mm grain radius [MN06, derived]. Films of 40 nm already keep sand from running [HOR97]. From moisture 0.08 the hand therefore forms a ball; below that it takes a handful.

### 3.2 Strength of damp sand

**Cohesion**
- In shear tests the apparent cohesion rises to 600 Pa and stays there from moisture ≈ 0.12 [RIC06].
- Tensile strength is 1000–1200 Pa at 45 % saturation [JIN16]. This gives c ≈ 0.94·σt ≈ 0.6–1.1 kPa (Mohr–Coulomb, derived).
- Between 5 and 70 % saturation it is nearly flat [SCH08, JIN16]. The friction angle saturates at little water [NSK05].
- Dry sand and slurry have no cohesion [MN06].

**Compaction**
- 2.5 % more density gives 20 % more tensile strength [JIN16].
- "Denser and firmer by patting" [MN06].
- Pakpour's castles were stamped at least 70 times per filling [PAK12].

**Wall height**
- A vertical wall stands up to Hc = 4c/(γ·√Ka) = (4c/γ)·tan(45° + φ/2) ≈ 7.52·c/γ [RANK].
- For a slope at angle β, Culmann gives Hc(β) = (4c/γ)·sin β·cos φ/(1 − cos(β − φ)). At 90° this is the same formula [RANK]. This is the textbook form, not checked online.
- We use γ = 16.9 kN/m³ and φ = 34°.
- The gain from cohesion falls with height as 1/H [HL98]; Culmann reproduces this.

**Field measurements**
- Beach holes have collapsed at 0.6–3.7 m depth [MAR07]. This corresponds to c ≈ 1–3 kPa (derived).
- Columns buckle elastically, with hmax ∝ R^(2/3): at 2 cm diameter they stand 27 cm, at 7 cm they stand 60 cm [PAK12].

**The law as used.** It is the same in the main grid and in the fine relief; a CPU copy is in `src/sim/sand/law.ts`.

```
c     = 1000 Pa · bond(m) · (1 − soaked·(1 − 0.4·perched)) · f(w)
bond  = smoothstep(0.03, 0.20, m)                      rises quickly, then stays flat
f(w)  = w ≥ 0 ? mix(1, 0.3, w) : mix(1, 2.5, −w)        loose 0.3 … stamped 2.5
H     = max(h − foot, 0)
x     = H·γ/(4c·cos φ);  A = 1 + x·sin φ;  B = x·cos φ
β     = π − asin(x/√(A² + B²)) − atan2(B, A), clamped to [φ, 89°]
crit  = tan β;  sandsim_RIGID if β ≥ 87° and c > 0
```

- `soaked` and `perched` are unchanged from the previous law; soaked starts at moisture 0.84.
- φ is the angle of the previous base value: 0.675 dry, less when soaked, 10 % less when loose.
- Rate and softness of sliding are unchanged.
- Soaked sand that is not perched loses its cohesion and behaves as before (under water 15–30° [WIKI]).

| Sand | w | c | upright up to | at 0.4 m | at 0.6 m | at 1.0 m |
|---|---|---|---|---|---|---|
| dry | – | 0 | – | 34° | 34° | 34° |
| damp, loosely poured | +1 | 0.3 kPa | 0.13 m | 64° | 57° | 51° |
| damp, grown | 0 | 1.0 kPa | 0.45 m | vertical | 81° | 69° |
| patted | −0.4 | 1.6 kPa | 0.71 m | vertical | vertical | 80° |
| hand ball, lump | −0.6 | 1.9 kPa | 0.85 m | vertical | vertical | 85° |
| stamped, mould | −1 | 2.5 kPa | 1.11 m | vertical | vertical | vertical |

A loose damp column of 0.2 m stands at 78.6°.

**Column rule.** Thin ridges and columns crumble as before (`grid.wgsl`), but only as far as the sand is unpacked: the rule is weighted with (1 − pack). Packed towers stand, as [PAK12] measures for thin columns. (As built, weighted by looseness instead, see 0.)

### 3.3 Moisture in the beach

Based on the retention curves of a North Sea beach (Noordwijk, D50 0.29 mm, van Genuchten) [HAL23]. S = 1 means saturated; a is the height above the ground water.

| a | 0.1 m | 0.2 m | 0.3 m | 0.5 m | 1.0 m |
|---|---|---|---|---|---|
| Drying branch (used) | 1.00 | 0.93 | 0.72 | 0.35 | 0.12 |
| Wetting branch | 0.82 | 0.53 | 0.37 | 0.21 | 0.11 |
| Previous code (`grid.wgsl`) | 0.64 | 0.12 | 0 | 0 | 0 |

**Which branch.** The drying branch is used (α 0.035/cm, n 4.5, m 0.42):

S_dry(a) = 0.0286 + 0.9714·(1 + (3.5·a)^4.5)^(−0.42)

The beach above the swash drains after every high tide, and draining sand holds more water than wetting sand. Measured: a quasi-saturated fringe of 110 ± 10 mm and retained water up to 217 mm [HB17]. Evaporation dries the surface only where the ground water lies deeper than about 0.9–1 m [SN18].

**Rules**
- **Moisture at depth** is computed, not stored (`bare` in `law.ts`):
  - `below = min(S_dry(a), 0.8)·smoothstep(skin, skin + 0.03, dug)`
  - `skin = 0.01 + 0.07·smoothstep(0.3, 1.2, a0)` m
  - a is the height of the exposed surface above the ground water, a0 that of the original surface.
  - A cell cut by a tool takes this value at once. The spoil carries the moisture from 5 cm below the cut.
- **Moisture band** (`band` in `law.ts`): `band·min(S_dry(a), 0.70)·(1 − smoothstep(0.45, 0.9, a))` replaces the fringe, also at start. The cap 0.70 leaves the swash as before. (As built, the cap rises to 0.9 at the ground water, see 0.)
- **Drying:**
  - The previous rate is multiplied by mix(1, 0.3, smoothstep(0.3, 0.45, a)), and by a further 0.33 where pack > 0.2.
  - Packed sand does not dry below 0.20.
  - The factor (1 + 1.5·w) of the previous drying now takes only the looseness.
  - This is time-lapse: real sand takes hours [HAL23].

**Consequences**
- Dug 8 cm deep, the floor has moisture 0.80 / 0.47 / 0.10 when the surface lies 0.25 / 0.5 / 0.9 m above the ground water.
- Where the surface lies 1.2 m or higher, one has to dig more than 10 cm or pour water from the bucket. Wetted sand then stays above 0.22 for at least 5 min.
- Where the ground water lies deeper than 0.9 m, the untouched surface stays dry (below 0.05).
- Moisture ≥ 0.3 reaches up to about 0.5 m above the ground water. Depending on slope (1:10 to 1:30) the dark band becomes 3–15 m wide, more than twice as wide as before.

### 3.4 Sand balls

- **Feel test** for fine sand [NRCS98]:
  - dry: "loose, holds together only undisturbed";
  - somewhat moister: "very weak ball with fingerprints";
  - moister still: "weak ball, darker".

  The first ball forms at S ≈ 0.1–0.2 (derived), hence the threshold 0.08 (`BALL_MOISTURE`).
- **Size:** a ball holds while ρ·g·R ≲ c, so up to R ≈ 3·ℓc. The cohesion length ℓc is 2–6 cm [GAN23, derived].
  - That gives about 6 cm for loose and 18 cm for firmly pressed sand.
  - One hand holds 3–8 cm, two hands about 12 cm (derived).
  - 12 size classes from 2.5 to 12 cm radius, each 1.153 times the one before (`BALL_CLASSES`).
- **Rest:** capillary hold does not weaken after about 5 min of settling [SCH08]. A resting damp ball therefore stays. It goes only by impact, water or being set in.
- **Impact** [BRA24]:
  - 16 mm balls of 150 µm glass beads with 5 % water first deform, then crack, and from 3.42 m/s shatter into many pieces.
  - Both energies grow with volume, so the breaking speed is roughly independent of size (derived).
  - Drop heights of 0.2 / 0.5 / 1 m give 2.0 / 3.1 / 4.4 m/s.
- **Thresholds used:**
  - Hold `h = bond(m)·(1 − 0.45·smoothstep(0.85, 1, m))` (`ballHold`).
  - Packing p: 0.2 from the shovel, 0.6 from the hand, 1 patted (`BALL_PACKING`).
  - On rock it bursts above `v_rock = 0.8 + h·mix(0.7, 2.6, p)` (`rockSpeed`): loose at 1.5 m/s, from the shovel at 1.9 m/s, from the hand at 2.6 m/s, patted at 3.4 m/s.
  - On sand it stays below 0.9 m/s (`LIE_SPEED`). Up to `v_splash = 1.5·v_rock` (`splashSpeed`) it flattens into a lump (hand ball 4.0 m/s, shovel ball 2.8 m/s); above that it falls apart into a flat mound.
- **Saturated:** a saturated ball has no suction and slumps [MN06]. A ball lying on sand with moisture above 0.9 falls apart.

## 4 Data model

The design's data model. Where the build differs, sections 0 to 0f say so.

| Field | Before | Design |
|---|---|---|
| `state.w` (rgba16f) | looseness 0..1 | signed density, −1..1: +1 loosely poured, 0 grown beach, −0.15 trodden, −0.4 patted, −0.6 hand ball, −1 stamped or mould. `loose = max(w, 0)`, `pack = max(−w, 0)`. Dithering keeps the sign (`common.wgsl`); the shading already clamps to ≥ 0 (`src/shaders/sand.wgsl`). |
| `ground.y` (512², rgba32f) | mean height from 4 points at ±0.5 m | foot: lowest height over the centre and 8 directions × {0.1, 0.25, 0.5, 1.0} m, so 33 lookups. Read only by `grid.wgsl` and `detail.wgsl`. Wall height H = max(h − foot, 0). |
| Strength, packed | crit/16 in 16 bits in the main grid, √(crit/9) in 7 bits in the fine relief | rigid marker `sandsim_RIGID` stored as 0xffff or 127 for β ≥ 87° and c > 0; other values at most 0xfffe or 126. Every place that mixes strengths first sets the rigid marker to `sandsim_STEEP` = 12 (85.2°). |
| Stamp kinds | 0–7 | 8 lump (set-in ball), 9 mould (bucket). Packing is stored in `item[3k+2].x = 1 + pack` for kinds 6, 8 and 9. Existing mounds write 1 there and so stay the same. `MAX_OPS` stays 16. |
| Fine relief bank | 1e-5 m per step, ±0.327 m | 2e-5 m per step, ±0.655 m (0.02 mm precision) |
| Physics probes (`probes.wgsl`) | looseness | `max(w, 0)`: all readers stay unchanged, no new slot |
| SandParams | – | `band` (1), `law` (1; 0 = old law for comparison runs). Not built. |
| CPU | `cohesion(m)` in SandBalls | `src/sim/sand/law.ts`: bond, packing factor, Culmann, moisture at depth, Beverloo, breaking speeds, size classes. Same numbers as in the WGSL. |
| Contracts (`contracts.ts`) | SandBrush, SprayBurst | `SandLump` and `SandMould`; `SandBrush.packing`; a `SprayBurst` of kind `stream` with rate, width and moisture |
| Sand balls | 6 sizes, 64 bodies | 12 classes of 2.5–12 cm, 96 bodies (the body pool holds 512), state "placed", at most 24 placed |
| Spray | splash, drip, sand | kind 7 `stream`. Rolling grains read `sand.hidden.g` (slid height). |
| Sounds | 18 kinds | plus `pat` (18), `trickle` (19) and `mould` (20), appended only. `mould` is not built. |

## 5 Flows

### 5.1 One sand step

`soak` (foot as minimum filter) → `touch` (feel of the stamps, moisture at depth) → `scan`/`list` → `evolve` → `seep` → fine relief. `evolve` runs: pre-mark → strength → sliding → arrival and marking → moisture. The fine relief computes the same law per texel.

**Pre-mark.** The packing of new stamps acts in the step in which they land, and only in touched tiles. Otherwise a fresh lump would slide in its first step according to the old state.

**Sign.** Everywhere the previous code assumed w ≥ 0, the rules are now:
- Arriving sand loosens as before. Packed cells only go back to 0: `w = min(w + arrived/0.01, 0)`.
- Under bodies `w = min(w, 0)` instead of 0.
- Flowing water releases packing (`exp(−dt·wet·1.6·speed)`), standing water does not.
- Relaxation over 1500 s applies only to w > 0.
- Digging loosens grown sand as before. Cut packed sand stays packed: `min(w + 0.2·worked, 0)`.
- Pressing pulls w toward the stamp's packing: the hand to −0.4, the feet to −0.15, each with 0.35·worked. Packed damp sand gives less; the pressing gain is multiplied by (1 − 0.5·pack·damp).
- Mound, lump and mould set w to −packing. Existing mounds have packing 0 and stay loose as before.
- Physics probes get `max(w, 0)`.

**Rigid.** Cells with β ≥ 87° do not slide. Soaking removes c; digging and flowing water release packing. Nothing stands forever.

### 5.2 A ball from start to end

1. **Forming.**
   - The hand presses still on sand with moisture ≥ 0.08. After 0.35 s a ball of 2.5 cm radius lies in the hand. It grows by 2.4 cm/s while pressing, up to 12 cm.
   - At each class boundary the extra volume is cut from the sand as a hollow (radius 2.8·r).
   - On release it snaps to its class; the bookkeeping is accurate to 1 %.
   - Its moisture is the volume-weighted probe of the cut, three frames after the cut.
2. **Holding.** The pointer ray is turned 0.14 rad down and 0.10 rad right; the distance is 0.5 + 2.5·r. A damp ball loses less than 4 % in 10 s. (As built: 0.26 and 0.30 rad, see 0b.)
3. **Changing size.**
   - Each notch changes one class.
   - Larger takes the volume from the damp sand spot pointed at, within reach. Without such a spot the pointer shows that it is not possible.
   - Smaller drops crumbs.
4. **Placing.**
   - On a click the ball glides in 0.3 s to the target, is released at speed 0 and sits with an imprint of 0.15·r.
   - Its state is then "placed": no timer runs, the body sleeps.
5. **Resting.** A placed ball falls apart only if
   - it is hit (above 0.35 m/s for 0.1 s, after the first second),
   - it stands more than 20 % under water for 1.5 s, or
   - the sand below is wetter than 0.9.

   It does not dry out.
6. **Setting in** (it becomes part of the beach).
   - This happens when a new ball is placed touching it, on a pat within 1.3·r, on Alt + click, or to the oldest once more than 24 lie.
   - The ball is squashed for 0.12 s, then the body becomes a lump stamp: a half ellipsoid, 1.1·r wide and 1.65·r high, with exactly 4/3·π·r³ volume and the ball's packing. (As built: the ground is filled up to a cap with the ball's curvature, see 0b.)
   - So balls stack into walls: three balls of 7.5 cm stand over 33 cm high (as built: 30 cm).
7. **Throwing and landing.**
   - On sand below 0.9 m/s it is placed.
   - Up to v_splash it becomes a flattened lump, drawn out in the direction of flight: height × s, width ÷ √s, with s = 1 − 0.45·(v − 0.9)/(v_splash − 0.9).
   - Above that it falls apart into a flat mound.
   - On rock it bursts above v_rock. In water it sinks as before.
8. **Limits.** At most 12 balls fly or break at once; placed balls do not count. Up to 96 bodies in total.

### 5.3 A handful of dry sand

- **Taking.** Below moisture 0.08 the hand takes a handful of up to 0.3 l. It grows while holding, like the ball, and is drawn as a loose ball of grains in the hand (0f). Carried, nothing runs out; opened with Alt or LT it runs at 222 g/s.
- **Running out.** 15 times per second a small heap is set at the ballistic landing point below the hand: a mound stamp of 1.5 cm radius (as built: 7 cm, see 0c) with the handful's moisture. The spray gets a stream (`stream`) and the sound a `trickle`. A cone of 30–34° grows below. (The design put this in a separate `src/physics/Trickle.ts`; it was built into `SandBalls.ts`.)
- **Pouring out.** On a click the hand glides to the spot in 0.3 s and opens.
- **Throwing.** An invisible carrier loses up to 90 % as a cloud in flight, at rate 6/s; the rest lands as a small heap. The rim of the break-up counts only this rest. (Replaced by spreading parts, see 0f.)
- **Shovel.** It also throws dry sand as a cloud instead of a ball.

### 5.4 Patting and building

- **Patting.** A short click (under 0.35 s, no drag) with an empty hand on sand is a press stamp with packing 0.4 and the sound `pat`. Each click goes 35 % of the way:

  | Clicks | 1 | 4 | 6 |
  |---|---|---|---|
  | w | −0.14 | −0.33 | −0.37 |

  After four clicks c = 1.5 kPa, and the wall stands upright up to 66 cm.
- **Building.**
  - Heap damp sand with the shovel (Alt) or the pour tool. It is then loose, w ≈ +0.35 and c ≈ 0.76 kPa.
  - Pat it firm, cut walls with stick or shovel, set balls on top.
  - Holes dug in damp sand stand upright up to 45 cm.

### 5.5 Sand mould (optional, not built)

- **Filling.** Scoop damp sand with the bucket, about 1.6 l per scoop; full is 6.44 l.
- **Patting.** Each click on the bucket raises packing by 0.17.
- **Turning out.** Holding turns the bucket over. This makes a mould stamp as a truncated cone: 11.4 cm radius at the bottom, 9.0 cm at the top, 19.6 cm high times the fill level, the edge rounded by 8 mm.
- **Result.** After six pats the tower stands upright; without patting its edge crumbles. Dry sand only runs out when turned over.

## 6 Controls

| Action | Mouse and keyboard | Gamepad | Touch |
|---|---|---|---|
| Form a ball | hand (1): press on damp sand and hold still; it grows while held | hold RT | hold finger still |
| Handful of dry sand | the same on dry sand; opened, it runs out | hold RT | hold finger still |
| Place or pour out | short click on the target | tap RT | tap |
| Throw | release with a swing; or press longer than 0.29 s and release (longer throws further); or G | hold and release RT | release with a swing |
| Ball size | mouse wheel, `]` and `−` | D-pad up/down | spread two fingers |
| Set ball into the sand | Alt + click | LT + RT | – |
| Open the handful | hold Alt | hold LT | – |
| Pat firm | short click with an empty hand | tap RT | tap |

- Over sand the hand pointer shows whether a press gives a ball (damp) or a handful (dry). (As built it does not yet, see 0c.)
- With stones the mouse wheel stays the distance.
- Labels in `bindings.ts` and `tools.ts` exist in German and English.
- The earlier rule "on sand it falls apart in 0.5–1 s" now applies only to thrown balls.

## 7 Budget

| Pass | Extra work | Estimate at 2560×1440, Ultra |
|---|---|---|
| sand (evolve) | Culmann with about 60 arithmetic steps per cell; pre-mark only in touched tiles | +0.01–0.02 ms |
| sand (soak, 512²) | 33 lookups for the foot | +0.01 ms |
| sand.detail | Culmann per texel | +0.01 ms |
| spray | stream up to 3000 grains/s (about 1000 at once), rolling grains up to 500, sampling kernel 64×64 | +0.02 ms |
| solids | up to 24 placed and 12 moving balls | +0.01 ms |
| scene (sand material) | packing look; side projection only on steep pixels | +0.02–0.04 ms |
| **Total** | | **about 0.08–0.11 ms, limit +0.2 ms** |

- Before this work, sand cost about 0.45 ms and sand.detail about 0.21 ms (`docs/notes/stones-in-sand.md`).
- CPU physics may take at most 0.3 ms more, with 24 placed and 12 flying balls.
- Quality levels get no new settings.

## 8 Acceptance checks

Each run once at 1280×720; only the timing run at the end runs alone at 2560×1440.

| No. | Criterion | Check |
|---|---|---|
| G1 | Dry cone from 0.5 l at 77 g/s: flanks 30–34°, base radius 9.2 cm ± 20 %, height 5.7 cm ± 20 % [PEL15, WIKI] | `checks.structures()` |
| G2 | A dry 30 cm step falls in 0.4–1.5 s to at most 36° [ARD02] | structures |
| G3 | Damp and loose (w +1): a 0.2 m column holds ≥ 75° (Culmann 78.6°), a 0.4 m column sinks to 58–70° (63.8°) | structures |
| G4 | Damp and grown (w 0): a hole 0.4 m deep and 0.6 m wide holds ≥ 82° for 60 s with ≤ 3 % depth loss; 0.6 m deep it sinks to 75–85° (81.4°) | structures |
| G5 | Patted (w −0.4) and stamped (w −1): a 0.6 m column holds ≥ 82° for 60 s with ≤ 3 % loss | structures |
| G6 | Mould stamp (packing 1) on damp ground: ≥ 19 cm high and ≥ 82° after 60 s. At moisture 0.03 a cone ≤ 34° within 3 s. Under ≥ 2.5 cm of water ≤ 31° within 30 s. In the swash 0.25 m above the ground water ≥ 70 % height loss within 180 s | structures, castle(180) |
| G7 | Dig 8 cm at 0.25 / 0.5 / 0.9 m above the ground water: floor moisture after 1 s 0.80 / 0.47 / 0.10 ± 0.05 [HAL23]; untouched surface more than 0.9 m above < 0.05 | structures |
| G8 | Standard sea after 90 s: moisture ≥ 0.2 over ≥ 2.5 m landward of the run-up limit. A spot on the upper beach wetted with the bucket stays ≥ 0.22 in the median for ≥ 5 min | band(90) |
| G9 | Patted area (w −0.4) after 600 s without water: w ≤ −0.35, moisture ≥ 0.20 | structures |
| G10 | Lump, flattened lump, mould and patting: centre ± 6 % of its own height, volume ± 2 % + 3 % of the moved sand + 5 ml; the D3D12 bug does not return | `relief.mjs` |
| G11 | `slopes(4)` dry, saturated and under water ± 2° against the old law; `washout(24)` ± 10 % | regression run |
| H1 | The ball is visible 0.45 s after pressing, grows 2.4 ± 0.3 cm/s up to 12 cm and snaps to one of 12 classes | controls test |
| H2 | Hollow = ball volume ± 1 %; hollows, lumps, small heaps, crumbs and outflow balance to ± 1 % | headless, controls test |
| H3 | Placing takes ≤ 0.35 s without breaking. A placed damp ball (m ≥ 0.12) stays ≥ 300 s [SCH08]. More than 20 % under water it falls apart in ≤ 2 s, as it does after an impact above 0.35 m/s | headless |
| H4 | On sand: a hand ball from 0.2 m (2.0 m/s) becomes a flattened lump without splashes; a loose ball from 0.5 m (3.1 m/s) falls apart; a throw ≥ 5 m/s gives the flat mound. On rock a patted ball survives 3.0 m/s and bursts at 4.4 m/s; a loose one bursts from 1.5 m/s [BRA24] | headless |
| H5 | Below moisture 0.08 no ball forms. A 0.3 l handful runs at 77 ± 8 g/s through a closed hand (empty in 5.8 ± 0.6 s) and at 222 ± 22 g/s open [MAN07]. Small heaps = outflow ± 1 %; thrown, it loses ≥ 85 % in flight | headless, controls test |
| H6 | A damp ball (m ≥ 0.2) loses < 4 % in 10 s of holding | headless |
| H7 | Three stacked balls (r 0.075 m, m 0.4) stand ≥ 60 s, the top ≥ 0.33 m high | app script |
| H8 | All existing controls and physics tests stay green; CPU physics takes ≤ 0.3 ms more | controls test, headless, app script |
| B1 | The stream shows ≥ 2500 grains/s at 77 g/s, without gaps at 240 Hz and in clumps [ROY09]. Grains land ≤ 2 cm from the small heap; rolling grains run at 0.13–0.65 m/s | lab/spray extras |
| B2 | Patted sand shows no ripples and at most 30 % of the previous glitter. Grain on 80° walls is stretched at most 2:1. Ball and lump differ in brightness by ≤ 10 % | lab/sand, `tools/measure.mjs` |
| B3 | Patting and trickling sound without clicks, peak ≤ −6 dBFS; 15 events per second merge without pulsing | lab/audio showcase |
| E1 | (optional) Bucket: 4 scoops, six pats and turning out give a mould stamp with packing ≥ 0.99 and 6.44 l ± 2 %. Dry sand only runs out; the water tests stay unchanged | controls test bucket |
| T1 | GPU at most 0.2 ms more at 2560×1440 Ultra, with two streams, 24 placed balls and a 3×3 m castle | one timing run at the end |

## 9 Risks

- **R1 Familiar things change.** Damp holes and footprints get vertical walls up to 45 cm; that is realistic [MAR07]. The swash zone stays soft through `soaked`. Mitigation: a `law` switch for comparison runs (not built; compared against the previous code instead), and the cap on trenches around stones in `grid.wgsl` stays.
- **R2 Code that assumes w ≥ 0.**
  - Known places: `grid.wgsl` (moisture and drying), the touch pass (`feel.y`), `probes.wgsl`.
  - Search for `state.w`, `s.w`, `feel.y` and "looseness" when touching this code.
- **R3 Rigid must not hold forever.** Soaking, digging and flowing water release it.
- **R4 Limits of the height field.** It cannot represent overhangs, and lumps have no undercut. Outside the fine window (±9.6 m, ±4.8 m on Low) edges get soft; the B-spline rounds over 2 cells.
- **R5 Bank.** It reaches ±0.655 m. Thin structures that stand more than 0.65 m above the main grid lose detail.
- **R6 Visitors on structures.** The visitor climbs towers (coarse surface); trampling comes later.
- **R7 Class change.** A body swap per class loses the contact history; a held ball can twitch for one step. Placed balls are never swapped.
- **R8 Queue.** It takes 16 stamps per step; extra ones are delayed, never dropped.
- **R9 D3D12 bug** with calls inside loops (`shapes.wgsl`). New kinds therefore run only through `sandsim_opCell`, and `relief.mjs` checks this.
- **R10 Time-lapse drying.** Packed sand never dries below 0.20. Structures stay until water or a tool takes them.
- **R11 Wide foot.** The foot over a 1 m radius overestimates H next to deep holes. Limit angles get flatter there; that is the safe side.
- **R12 Flat heap.** Resolved (0d): the handful has its own model, a cone at the angle of repose that only scales evenly.
- **R13 SandBalls in Node.** The import from three/webgpu is replaced by `physics/math.ts`; otherwise the headless test does not load.

## 10 Out of scope

- Trampling structures with the feet
- Kneading balls in the hand
- Overhangs and tunnels
- Drip castles
- Ball stacks as jointed bodies (setting in covers this)
- Separate quality settings
- Hysteresis with rising ground water (wetting branch)

## 11 Code layout

| Part | Content |
|---|---|
| Contracts and shared law | `src/app/contracts.ts`, `src/sim/sand/law.ts`, control labels |
| Sand law and moisture (GPU) | `src/sim/sand/common.wgsl`, `grid.wgsl`, `shapes.wgsl`, `detail.wgsl` |
| Hands, balls, handful | `src/physics/SandBalls.ts`, `SandFlight.ts`, `src/app/controls/Hands.ts`, `Grip.ts`, `Strokes.ts` |
| Grains, stream, look and sound | `src/render/spray/`, `src/shaders/sand.wgsl`, `src/render/materials/sand.wgsl`, `src/audio/dsp/events.ts` |
| Sand mould | optional, not built |

## 12 Sources

"Checked" means the page or PDF was read. "Search result" means only the search result was seen.

- [ARD02] Aradian, Raphaël, de Gennes 2002. Surface flows of granular materials. C. R. Physique 3:187–196. doi:10.1016/S1631-0705(02)01304-X. Checked.
- [BRA24] Braysh, Mutabaruka, Radjai, Mora 2024. Breakage dynamics and scaling of wet aggregates of rigid particles. JFM 1000:A39. doi:10.1017/jfm.2024.798. Checked.
- [GAN23] Gans et al. 2023. Collapse of a cohesive granular column. JFM 959:A41. doi:10.1017/jfm.2023.180. Search result and abstract.
- [HAL23] Hallin, van IJzendoorn, Homberger, de Vries 2023. Simulating surface soil moisture on sandy beaches. Coastal Eng. 185:104376. doi:10.1016/j.coastaleng.2023.104376. Checked.
- [HB17] Hird, Bolton 2017. Clarification of capillary rise in dry sand. Eng. Geol. 230:77. doi:10.1016/j.enggeo.2017.09.023. Checked.
- [HL98] Halsey, Levine 1998. How sandcastles fall. PRL 80:3141. arXiv:cond-mat/9801204. Checked.
- [HOR97] Hornbaker, Albert, Albert, Barabási, Schiffer 1997. What keeps sandcastles standing? Nature 387:765. doi:10.1038/42831. Checked.
- [JIN16] Jindal 2016. Effect of pore-water surface tension on tensile strength of unsaturated sand. MSc thesis, York University. Checked.
- [MAN07] Mankoc et al. 2007. The flow rate of granular materials through an orifice. arXiv:0707.4550. Checked.
- [MAR07] Maron, Haas, Maron 2007. Sudden death from collapsing sand holes. NEJM 356:2655. Search result.
- [MN06] Mitarai, Nori 2006. Wet granular materials. Adv. Phys. 55:1–45. doi:10.1080/00018730600626065. Checked.
- [NRCS98] USDA NRCS 1998. Estimating Soil Moisture by Feel and Appearance. Program Aid 1619. Checked.
- [NSK05] Nowak, Samadani, Kudrolli 2005. Maximum angle of stability of a wet granular pile. Nature Physics 1:50. doi:10.1038/nphys106. Checked.
- [PAK12] Pakpour, Habibi, Møller, Bonn 2012. How to construct the perfect sandcastle. Sci. Rep. 2:549. doi:10.1038/srep00549. Checked.
- [PEL15] Pelletier et al. 2015. Dynamics of sediment storage and release on aeolian dune slip faces. JGR Earth Surface. Search result.
- [RANK] Critical height of an unsupported vertical cut, 4c/(γ·√Ka). Textbook formula. Search result.
- [RIC06] Richefeu, El Youssoufi, Radjaï 2006. Shear strength properties of wet granular materials. arXiv:cond-mat/0604368. Checked.
- [ROY09] Royer et al. 2009. High-speed tracking of rupture and clustering in freely falling granular streams. Nature 459:1110. doi:10.1038/nature08115. Checked (lab page).
- [SCH08] Scheel et al. 2008. Morphological clues to wet granular pile stability. Nature Materials 7:189. doi:10.1038/nmat2117. Checked.
- [SN18] Schmutz, Namikas 2018. Measurement and modeling of the spatiotemporal dynamics of beach surface moisture content. Aeolian Res. 34:35. doi:10.1016/j.aeolia.2018.08.001. Checked (abstract).
- [WIKI] Wikipedia, Angle of repose. Checked.
- [ZY10] Zhu, Yang 2010. Animating sand as a surface flow. Eurographics Short Papers. Checked. Precedent for showing grains as particles only where the height field slides.
