# Stones in the swash: scour and contact with the sand

Code: `src/sim/sand/BodyMaps.ts` (maps of the tops of fixed bodies), `common.wgsl` (`sandsim_frozen`, `sandsim_fixedTop`), `grid.wgsl` (`sandsim_bodyAt`, `sandsim_paint`, the roof of a cell, `sandsim_cellLoad`), `detail.wgsl` (`refine`).

## What caused the artefacts

Measured after 240 s of the default sea and of the Surf preset, on 16 sections per stone with one sample per centimetre.

- Boulders flare out below the sand, and their top view includes the buried foot. The sand was cut down to the underside over all of it. This left slots 10 to 40 cm deep along the stones, with walls of 75 to 87 degrees, from the moment the stones were placed.
- The cut cells lie hidden in the stone, but the B-spline that draws the sand reaches two cells in. It pulled the visible sand down along the foot: grooves, teeth along the 3.5 cm cells, stretched texture and jagged shadows.
- Water filled the slots and spread films with stepped edges.
- A first fix judged per main cell, from the solids map, whether a body lies within the beach. It left one-cell pits where a texel of the solids map was empty, and saw-teeth where the fine relief used the decision of its main cell. Pebbles lost their prints, and held sand could only sink.

## Rules

- **Fixed bodies print nothing.** The layout boulders (`Body.fixed`) get maps of their tops, texel for texel like the underside maps (`fixedFine`, `fixedWide`). Loose stones, pebbles, bodies in motion and tools keep the cut and their prints.
- **Sand inside a fixed body is frozen.** This is sand above the underside and more than 5 mm below the top. It gets no wash, no slides, no tools and no recovery.
  - Each step the main grid paints it from the open cells within two cells: the mean of height and state, weighted by 1/d².
  - The painted height is clamped between the underside + 1 mm and the top − 6 mm.
  - When the sand beside it rises over the top, the cell is open again.
  - Hidden sand is not booked. What the fine relief hands to a frozen cell goes on to the nearest open cell.
- **The fine relief decides per texel** (5.9 mm). It uses the highest top among the four texels that the underside lookup reads.
- **Sand over a fixed body is open beach.** Sand below its underside may not rise into it.
- **Scour limit.** Scour near solids fades out 8 to 20 cm below the open sand 1.1 ring widths further out. Where another stone stands there, the undisturbed beach at the cell is the baseline instead.
- **Moat walls under water** stand no steeper than tan 0.62 (32 degrees), and they slide at a rate of at least 0.06. This is kept from the first fix.
- **The sand mesh is bilinear again**, as before the first fix. The steps that the B-spline in `bed_height` was meant to hide are gone, and the spline ran for every caller of `bed_height`.

## Numbers from the literature

- Angle of repose: 30 to 34 degrees, dry and submerged. Damp sand stands steeper only at low saturation. Apparent cohesion holds near-vertical walls only up to about 4c/γ, roughly 0.1 m. Faces where ground water seeps out fail at about half the angle of repose.
- Scour at piles under waves: S/D = 1.3 (1 − exp(−0.03 (KC − 6))) for KC > 6 (Sumer and Fredsøe). Steady currents give 1.0 to 1.5 diameters.
- Piles in the swash zone, field study (EGU23-16285): the scour grows during the uprush and refills largely during the backwash.
- look-targets.md: a collar of foam at stones, tails of 0.5 to 1.5 m in the backwash, holes 8 to 15 cm deep.

## Measured

The columns are before the fixes, the first fix and now. All values are at 240 s, on 16 rays per stone (96 rays per sea). A sample counts as visible unless it lies inside a solid.

| | before | first fix | now |
|---|---|---|---|
| Rays with a visible wall over 45 degrees, default | 23 | 21 | 0 |
| Same, Surf | 25 | 23 | 1 |
| Steepest visible wall, default | 85 | 86.5 | 30.5 |
| Steepest visible wall, Surf | 84.7 | 84.9 | 48.2 (loaf; before 50.3) |
| Fine maps of the views A, B, C: visible texel pairs over 34 degrees | 3694, 6182 | 1643, 5233, 3684 | 0, 0, 0 |
| Height jump along the contact line, p95, mm | 14 to 28 | 10 to 18 (max 93) | 0.2 to 1.7 (max 2.4) |
| Loose stones without a print (pebbles, stones) | | 3/30, 8/34 | 0/30, 0/34 |

Deepest drawn sand below its start, within 80 cm of the stone, default / Surf, in mm:

| | dome | whale | skull | block | loaf | peak |
|---|---|---|---|---|---|---|
| before | 227 / 221 | 156 / 156 | 119 / 119 | 189 / 189 | 67 / 67 | 75 / 78 |
| now | 95 / 134 | 56 / 119 | 87 / 88 | 159 / 200 | 121 / 100 | 78 / 76 |

The deepest values before include the slots. Now the deepest moats lie between the dome and the block, and at the small stones.

At 240 s no frozen cell on the rim of a stone lies more than 5 cm below its open neighbours. The first fix had 28 to 131 such rim cells per stone.

After 600 s (240 s default, 120 s Surf, 240 s of calm swell):
- The deepest moat is 119 mm, against 144 mm at 240 s. It does not run away.
- Still no frozen rim cell lies more than 5 cm below its open neighbours.
- Every loose stone still prints.

GPU time in ms, at the start in one session. It is measured as the first fix measured it: 1.5 s of play, then the mean of 6 samples 0.5 s apart. "As before" is the same code with empty top maps, so the sand below the boulders is cut as before the fixes.

| | total | scene | sand | sand.detail | sand.bodies |
|---|---|---|---|---|---|
| Start view, as before | 3.000 | 1.072 | 0.449 | 0.275 | 0.009 |
| Start view, now | 2.973 | 1.097 | 0.447 | 0.212 | 0.009 |
| Close (view A from above), as before | 2.672 | 0.733 | 0.476 | 0.273 | 0.008 |
| Close, now | 2.597 | 0.727 | 0.470 | 0.214 | 0.008 |

The sand passes cost no more, and the fine relief costs 0.06 ms less. The scene pass runs the same shaders in both. It moves with the state of the sea: 0.90 to 1.23 ms at the start view in earlier runs without the fixes.

## The start view

The start views before and now differ across the swash, not only at the stones: 150,621 pixels differ. These are the maps after the 31 s of sea before the first picture, now against as before. Cells that differ by more than 0.5 mm in height:

| Distance from the nearest body | Cells | Largest |
|---|---|---|
| below a body | 15616 of 16318 | 1.07 m |
| 0 to 0.3 m | 17922 of 22134 | 94 mm |
| 0.3 to 1 m | 23768 of 48680 | 60 mm |
| 1 to 3 m | 20719 of 84450 | 9.9 mm |
| beyond 3 m | 1031 of 9898 | 3.2 mm |

Water depth differs by more than 2 mm in about half the cells at every distance, by up to 0.42 m beyond 3 m. The waves themselves run differently.

The same code loaded twice gives the same start:
- Height: 215 cells over 0.5 mm, all within 1 m of a body. The largest difference is 15 mm beside the bodies and 0.06 mm beyond 1 m.
- Water depth: 137 cells over 2 mm, at most 8 mm.

So the difference is not a leak. The two loads run the same code and differ only in the top maps, which hold values only below fixed bodies. The sand at the stones decides how the swash runs around them: the slots before the fix took water in and gave it back. In 31 s the changed waves carry that over the swash, and they wet and move the sand elsewhere a little differently. The differences in the sand fall off with the distance from the stones: 94, 60, 9.9 and 3.2 mm.

## Still open

- **Hidden sand is not conserved.** Where a moat gets deeper than the base of a fixed stone, the held sand stands above the moat floor, hidden in the stone: up to 6.8 cm at the dome and the loaf (default, 240 s), 7.7 cm after 600 s and 9 cm at the whale in Surf. A real stone would settle into its moat.
- **Trail marks at small fixed stones.** Stones up to 0.45 m (`LARGEST_TRAIL`) draw a crescent moat in front and a ridge in the lee into the fine relief while they are bedded. Fixed ones are bedded now, so the marks form in full: 5 to 6 cm at the loaf, on top of 3 to 5 cm of scour in the main grid. In Surf the outer edge of the loaf's crescent reaches 48 degrees over 2 cm. Before the fixes it was 50 degrees there.
- **Foam collars.** Foam now lies along the stones on flat sand instead of in a dark moat. In the channel between the skull and the dome it can cover the sand completely.
- **Water films beside stones.** Thin films once spread onto the sand from the membrane inside stones. The contact line now follows the current water surface (see [Water under overhangs](look-targets.md#75-water-under-overhangs)).
- **A dark blue sliver under the whale's overhanging tip**, seen at eye height. Water in the gap below the tip is lit by the sky and mirrors it.
  - Scaling the sky light and the sky mirror of the water by the sky occlusion map removed the sliver.
  - But that map is dark wherever a stone stands. It also turned the water over awash rocks in the start view into dark green slabs, so the change is not in.
  - To tell water below a stone from water over it, the water material needs the top and bottom of the solids. Those are bound in `surfaces.ts`.

## Sand wall at a thrown boulder

A boulder of 1.6 m (1.9 t) thrown onto dry dune sand (x 3, z 7; 8.4 m/s) left a thin, upright sheet of sand in front of it 0.25 s after the hit, and then a heap plastered against it.

**Cause**, read back cell by cell along four sections:
- At 0.25 s, 0.16 m³ of displaced sand lay in transit below the resting boulder, up to 37 cm per cell. It drained only through the cells along the outline of the body, over about 2.5 s.
- The squeeze in `sandsim_slide` pushed sand above a roof into the open cell beside it at 0.235 of the excess per iteration, however high that cell already stood. The first open cell rose to 92 cm above the beach. At 2.75 s the heap there was still 60 cm high, with faces of 52 to 57° in dry, loose sand, which rests at 31°. The slides wear such a column down over seconds.
- Ruled out by the readback and earlier runs: the slide lock below a body, the cohesion of the displaced sand, and the underside maps (they end where the physics hull ends, within a cell).

**First fix.** On the map where transit runs, no squeeze goes into open cells. Sand above a roof at the edge of the body goes out as transit to its lowest open neighbour, but not into the furrow behind a moving body. Transit lands on open sand only up to tan 0.6 (31°) above the lowest open neighbour; the rest runs one cell further downhill each step (`sandsim_lands`). This follows Sumner et al. 1999: what a body displaces goes to the edge of its print and is eroded to the angle of repose. A 1-D model of this law holds the slope at 31° throughout, with the volume kept to within float rounding.

Measured 2.75 s after the hit, on 24 rays, visible sand only:

| | before | now |
|---|---|---|
| Highest sand above the beach before the throw | 54 cm | 24 cm |
| Rays with more than 3 cm of height on slopes over 45° | 22 | 12 (only on the side it ploughed towards) |
| The 11 rays behind it and to the side with such a step | 9 | 0 |
| Boulder at rest (y) | 1.159 m | 1.190 m |
| Stone of 30 kg without god mode: rim, steepest | 6.1 cm, 38–44° | 5.5 cm, 39° |

**Second cause: the heap stood higher than the boulder beside it.** A second readback at 2.75 s (`lab/sandsim/steps/rock-diag.mjs`) found every step steeper than 45° in dry, loose sand. The sand had no cohesion, and none of those steps was on the outer face: in front the heap fell away from the boulder at 32°. The steep part was the inner side. The first open cell beside the boulder stood 28 cm above the beach, the top of the boulder in the cell next to it only 9 cm. Sand above that would lie on the flank of the boulder, which this grid cannot hold, since no cell has sand above a body. So the heap stood as a collar higher than the stone's edge. Neither the fine relief's `lift` nor the slide rate was to blame.

**Second fix (removed again by the third fix, see below).** Open sand beside a loose body stands no higher than the top of the body in the neighbouring cell plus tan 0.6 times a cell (`sandsim_Around.lean`, top from the solid map). Transit lands only up to that height, and loose sand that a tool heaps there or that slides in rolls on to the lowest open neighbour. Damp sand that stands as a wall stays (crit ≥ 1), and fixed bodies can still be buried. A neighbour counts as covered only where the body lies on its sand, as `roof` in evolve does. Sand under an overhang or between two rocks stays open, so transit no longer piles up in a single cell there.

Measured 2.75 s after the hit, on 24 rays, visible sand only (`lab/sandsim/steps/rock-wall.mjs`):

| | before | first fix | now |
|---|---|---|---|
| Highest sand above the beach before the throw | 54 cm | 24 cm | 12 cm |
| Rays with more than 3 cm of height on slopes over 45° | 22 | 12 | 11, all a slot at the contact line (below) |
| Boulder at rest (y) | 1.159 m | 1.190 m | 1.193 m |
| Stone of 30 kg without god mode: rim, steepest, rays with a wall | 6.1 cm, 44°, – | 5.5 cm, 39°, 0 | 5.2 cm, 42°, 0 |

**Still open: a slot at the contact line.** In front, the drawn sand dips into a narrow slot right at the outline of the boulder and then rises steeply to the low heap. This is not a heap of sand. The drawn surface is the cubic B-spline of the main grid plus the fine relief, and the spline blurs the crater floor below the boulder (−22 cm) out over the first open cell. That cell held 28 cm and was drawn at 17 cm. Where the edge of the boulder is low, as in front of this wedge-shaped one, the dip shows from above. The fine relief cuts only below bodies and leaves this blur outside them.

Proposed fix: in refine (detail.wgsl), raise open texels beside a body to the spline with covered cells replaced by the open cell nearest to the texel, paid by the main grid through its transit. Built and measured with the fourth fix (below): it changed none of the steep rays, so it is not in.

The measuring scripts are in the repository: `lab/sandsim/steps/rock-wall.mjs` (photos and the 24 rays; exit code 1 on a wall) and `lab/sandsim/steps/rock-diag.mjs` (readback along four sections, the steep steps with the state of their cells, the crater and every heap a tool laid down). Both run through tools/shot.mjs with `--script <file> --dir <folder>`, alone (SWASH_SLOTS=1). Each takes one GPU run of about a minute.

### The rim grows up beside a rock laid down (third fix)

When the big two-lobed rock of the scene is laid onto dry sand, its rim grows up as a ramp with a sawtooth edge and a dark gap, while the rock lies still. `lab/sandsim/steps/rock-rest.mjs` reproduces it: a rock of size 2.4 and a stone of 0.35 are set down 2 cm above the dry sand and left lying for 45 s. The script reads back main grid, fine relief and transit in a box around each, and the rise of the drawn sand beside them.

**Cause, in two parts.**
1. **The rock sank too deep.** The contact law (`solveSand` in src/physics/sandContact.ts) carried a body by the volume it displaced (resistive force theory) plus a little cohesion. It had no term for the width of the footprint, so a boulder sank in proportion to its radius: by a fifth of it, 26 cm for the rock of the scene. Terzaghi and Vesic's bearing capacity has a width term, 0.5 γ B Nγ sγ: a wider footing has to shear a bigger wedge of sand aside. For 4.7 to 16 t on grown dry sand, that gives 5 to 8 cm. The 26 cm displaced about 430 l of sand.
2. **The displaced sand seeped out for seconds.** Below a body at rest, the sand above its underside left only through the squeeze between the cells below it, which spreads it like heat. Below a body two metres wide that took 5 to 15 s, and the heap beside it grew all that time. Sumner et al. (1999) move what a body displaces straight to the edge of its print.

**Fix.**
- The contact law adds Terzaghi's width term (`WIDTH_BEARING`: N_γ 35 for 33°, s_γ 0.6 for a round footing; flooded sand weighs 10 instead of 17 kN/m³; loose sand bears a third, as with `firm`).
  - It counts only the width beyond 25 cm (`CALIBRATED`). The stiffness was fitted to stones of the hand, whose footprints are at most that wide, so it already holds their share.
  - Stones of the hand stay exactly as they were: furrow depths and the throws in lab/physics/headless.ts are unchanged.
- Below a body that does not move over the ground, the displaced sand goes a cell a step towards the neighbour below which the underside lies highest (`sandsim_outward` in grid.wgsl). For a rounded body that is the shortest way to the outline.
- `sandsim_Around.lean` and the roll-off at the end of evolve are gone. They capped how high sand may stand beside a body, which treated the symptom.

Laid down headless (lab/physics, `SyntheticBeach`), sink after 10 s:

| | 31 kg | 1.15 t | 4.7 t | 16 t |
|---|---|---|---|---|
| dry grown, before | 3.3 cm | 10.6 cm | 16.9 cm | 25.4 cm |
| dry grown, now | 3.3 cm | 7.6 cm | 10.6 cm | 14.5 cm |
| dry loose, before | 5.6 cm | 19.0 cm | 30.6 cm | 46.2 cm |
| dry loose, now | 5.6 cm | 13.7 cm | 19.9 cm | 28.3 cm |

On the GPU (rock-rest.mjs, RTX 5090), the rock of the scene on dry sand:

| | sink | displaced | in transit after 5 s | rise beside it at 5 s / 45 s |
|---|---|---|---|---|
| before | 25.6 cm | 430 l | 86 l | 28.3 / 30.5 cm |
| now | 19 cm | 233 l | 0 l | 25.9 / 25.5 cm |

The rise no longer grows while the rock lies still, and the gap and the sawtooth edge at its foot are gone. The stone does not change (rise 1.7 cm, sink 3.1 cm). Between 5 and 45 s the fine relief below the rock loses about 4 l (7 l before); this is not explained yet.

**Fourth fix: packing and the flank.**
- **Packing, the one deliberate exception to "neither made nor lost".** Vesic sorts the failure of sand under a footing by its density. Loose sand fails by punching: the footing sinks by packing the sand below it, and the ground beside it hardly rises. Dense sand fails in general shear and heaves up.
  - In evolve, a share of the sand that a body presses down where it stands now packs below it instead of going out (`sandsim_packs` in grid.wgsl). The share follows the packing `state.w`: all of it in loose sand, three quarters in the grown beach, none in stamped sand. It is weighted by the square of the cosine of the body's way from the vertical, because what a dragged body meets it pushes ahead.
  - The packing raises `state.w` by the packed height over 0.12 times the body's reach. A body that keeps sinking therefore packs the sand until it is dense, and only then pushes it out.
- **Why it first packed nothing.** `BodyMaps` measured the velocity over the ground at the origin of the mesh. A rock that tips onto its face as it sinks turns about its middle, and its origin swung sideways at up to 1.2 m/s, as if it slid. The velocity is now taken at the middle of the shape (`Shape.centre`, the centre of its bounding sphere), and the share is weighted rather than cut off at 0.03 m/s.
- **The flank.** Sand beside a loose body follows the same angle-of-repose law as on sand, with the body's surface (the top from the solid map) as the neighbour's height:
  - transit lands no steeper than that (`sandsim_landsWith`);
  - sand that stands steeper over the body than its strength allows slides off at the slide rate (`sandsim_offFlank`). Damp sand stands steeper by its own strength.
  - The grid holds no sand on a body, so what slides goes on to the lowest open neighbour.
- **Tried and taken out again:** a spline at the contact line that leaves out cells below a body (fine relief). It changed none of the measured steep rays.

On the GPU (RTX 5090), the rock of size 2.4 is laid down and tips onto its face:

| | sink | packed | displaced into transit | rise beside it at 5 s / 45 s |
|---|---|---|---|---|
| third fix | 19 cm | 0 l | 233 l | 25.9 / 25.5 cm |
| now | 18.7 cm | 79 l | 156 l | 22.3 / 22.6 cm |

- The stone of 0.35 m: rise 1.0 cm (was 1.7), sink 3.1 cm.
- The thrown boulder (rock-wall.mjs): rim 13.4 cm (was 16.1 without the lean cap, 12 with it), 8 rays still with a step steeper than 45°.
- The thrown stone of 30 kg: rim 4.0 cm (was 5.3), 41°, no wall.
- relief.mjs: all claims hold.

**Still open.**
- **The apron beside the laid-down rock**, 22 cm at 31°, on the side it tips towards. This rock tips over as it is laid down, and what its tipping side pushes aside heaves up, as it should. A rock laid down on its face without tipping has not been measured. Whether it matters in play has not been judged yet.
- **The 8 steep rays at the thrown boulder.** Neither the flank law nor the spline without covered cells removed them, so the cause is neither the heap above the flank nor the spline alone. They lie on the side the boulder ploughed towards (rays 2 to 11 of rock-wall.mjs, 83 to 86°, up to 21 cm). Next step: one run of `lab/sandsim/steps/rock-diag.mjs`, which reads the cells back along sections through the boulder and lists every steep step with the state of its cells.
- **The fine relief below the rock loses 3 to 4 l** over 45 s. This is not explained yet.

### A needle in open water

A slit between the lobes of a sunken rock can leave one uncovered cell with all four neighbours in the
print. On the distant grid the squeeze treated any uncovered cell as having zero pressure. Each neighbour
could keep feeding the slit, even after the stone came to rest. No sand could slide back under the stone.
Near the visitor, transit also deposited its entire load when there was no open neighbour. The resulting
column was only 3.5 cm wide. Whether a vertex of the beach mesh hit it depended on the viewing distance.

Both paths now require an outlet. Pressure under the rock spreads towards other edges, and transit in a
blind gap goes back under the rock. At an open edge the height above the slope of repose supplies opposing
pressure until the heap slides away. Both sides of a face use the same neighbourhood from the start of
the step, even across a tile boundary.

In the beach scene on high, seven 2.8 m `boulder_slab` rocks were thrown from y 2, z −16 at x −13 to 17
in steps of 5 m, with velocity (0, 2, −5.5) m/s. After 2.6 s of play and another 6.5 s of bed evolution,
the largest rise in the main grid fell from 6.256 m to 0.397 m. Around the rock thrown from x 12 the cut
and fill each measured 258 litres after the change.

`await lab.checks.gap()` in the sand lab presses two 13 × 13 footprints with an open centre into the bed.
It checks the centre, depression and outer rim on both sides of the fine map boundary. With a stroke of
18 cm the centre stayed level in both cases. After 1.5 s the prints were 17.86 cm deep nearby and
15.85 cm far away.
