# Ocean big and small: design

Status: steps 0 and 1 of the plan (5) are built. The shared numbers have one home in src/app/contracts.ts, and `sea_at()` in src/ocean/seaSample.ts serves both the water rim (`continuity()` in src/sim/water.wgsl) and the materials. The cay's shelter is now the scene's `scene_shelter()` (src/world/scenes). Steps 2 and 3, the sea floor and the sea field solver, are built and checked in lab/sea (src/ocean/SeaFloor.ts, seafloor.wgsl, SeaField.ts, sea.wgsl; results in sea-field.md). The app does not use them yet. Steps 4 to 10 are not built. "Today" in this note means the code before step 1: cnoidal crests, a 2.2 m shelf and the far floor down to 11.2 m.

## 1 Goal

One sea at two scales: far out and at the beach.

What the visitor sees:

- One swell crest can be followed from the horizon to its run-up on the sand. It never jumps, fades or changes shape where one level hands over to the next.
- Far out the swell comes in sets. Over the shelf the crests slow down, shorten, steepen and swing towards the cay. Behind the cay the sea is calmer, and crests from both sides cross.
- In a big swell the highest crests of a set break on a bar far out. A white line runs along the crest and leaves a fading trail. Behind the bar the waves are lower, then they break again at the beach.
- At the beach everything stays as it is: bores, run-up, backwash, lace, sand.
- Wind waves and whitecaps ride on top everywhere.

Far out this is a wave model of the kind coastal engineers run (refraction, shoaling, diffraction, breaking loss). It is solved on the GPU for the cay's sea floor and played back phase-true every frame. At the beach today's shallow-water simulation takes over the same waves.

Acceptance: a wave can be followed from the horizon to its run-up, with no seam between levels. The big level costs at most 0.5 ms GPU on ultra. The beach level costs what it costs today.

Not a goal: interaction far out (stones, wakes). That stays with the beach level, which can follow the visitor later (3.8).

## 2 Starting point

- `LongWaves` (src/ocean/longwaves.ts) builds 12 swell components (3.3): a groundswell at the peak period with 90 % of the energy, and a younger swell of 11 components at 1.03-1.36 times its frequency (5.7-7.5 s). For the default swell (setting -9°) the groundswell comes from -14° and the younger swell from +14° to +45°. Every wavenumber is for the shelf, `SHELF_DEPTH` = 2.2 m.
- Rim: `continuity()` (src/sim/water.wgsl) relaxes h, u, v within `Water.rim` = 6 m of the square's edge towards `swell_at()` times `swell_shelter()`, a made-up lee. The time constant is 71 ms at the edge and about 0.3 s at 3 m in. The edges are walls; the zone swallows outgoing waves.
- Open sea: `swell_surface()` (src/render/common.wgsl) sums the same components with the same cnoidal profile. It adds a shoaling gain, a WKB stretch of z in front of the beach and its own copy of the shelter. The floor outside is `sea_depth_far(square_distance)`: 2.2 m at the square, 11.2 m from 150 m beyond it, with square contours.
- Seam: `surface_at()` and `water_vertex()` (src/render/materials/water.wgsl) blend fine and far over the outer 3 m (`domain_mask`). That is inside the zone, where the solver is pinned to the formula. Same formula, same clock (`water.time`), same `swellGain`: exact by construction.
- Floor: island.wgsl forces 2.2 m over the last 8 m to the edge, so floor, rim and formula agree. Near the cay's tips this deepens the edge from about 1.3 m to 2.2 m.
- Foam is zero outside the square. FFT whitecaps are everywhere. `Lookup.open()` treats the sea outside as flat and 8 m deep.
- Missing: refraction in 2D, shoaling other than straight in front of the beach, a real lee, breaking far out. Sets and short crests come only from the 12 components.

## 3 Architecture

The beach level stays. The far level becomes a stationary wave field per swell component, solved once per sea state for the real floor around the cay. Every frame the components are summed into the moving sea. The beach rim and the renderer read that one sum through one function.

This is how coastal engineers couple scales: a model offshore feeds a phase-resolving model at the beach (SWAN to SWASH or XBeach). Here it is cut to a frame budget. None of the shipped games found does refraction, shoaling and breaking at runtime. They damp an FFT or Gerstner sea by depth and build shore waves by hand.

### 3.1 Levels

```
far out ------------------------------------------------------------------> beach
| horizon             | sponge    | sea field                    | zone | beach level  |
| plane waves, 11.2 m | 200-256 m | 2 m cells, 12 components     | 6 m  | 3.5-9.4 cm   |
```

| Level | Extent | Cells | Model | Why |
|---|---|---|---|---|
| Horizon | beyond the field to the end of the mesh (13 km) | none | 12 plane waves over a flat floor at h_far = 11.2 m, cnoidal crests, footprint filter per component: today's code without shelter, stretch and gain | Exact over a flat floor |
| Sea field (new, `Sea`) | 512 × 512 m around the origin | 256² at 2 m, 12 components | Linear mild-slope equation per component, iterated to its steady state, with breaking loss (3.2) | Refraction, shoaling, diffraction behind the cay, crossing seas, breaking loss on a bar, local group speed. One explicit stencil |
| Beach (`Water`, as today) | 72 × 72 m | 768-2048², 9.4-3.5 cm | Shallow water after Stelling and Duinmeijer | Bores, run-up, drying, interaction |
| Wind waves | everywhere | FFT cascades | Tessendorf, as today | Shorter than 8 m, damped by depth only |

Why the beach level hands over at 2.2 m: shallow water has no dispersion. At 2.2 m it runs 1.5-10 % too fast (2.6 % at the default 7.7 s). At 11 m it runs 8-69 % too fast, and crests turn into fronts too early. So it must only see shallow water.

Why a field and not a second height grid: a height grid over the shelf needs 2 m cells as well, and plain shallow water is wrong there. A dispersive solver is right but costs 5-20 times the budget. A height grid also needs spin-up, interpolation in time at the seam and its own rim forcing. The field is stationary for a sea state: no spin-up, no drift, no mass to keep.

Why 512 m is enough: the floor changes only near the cay. Today's far floor is flat at 11.2 m from 186 m out on the axes and 201 m on the diagonals; step 2 makes it about 190 m all round. Over a flat floor the horizon's plane waves are the exact solution. So the field only has to cover the changing floor plus a sponge. The visitor flies at most 170 m out. Features farther out (a reef, a bank) need a second, coarser field (3.11).

### 3.2 The sea field

Per component: angular frequency ω, local wavenumber k(h), phase speed c = ω/k, group speed c_g, n = c_g/c. The time-dependent mild-slope equations (Copeland 1985; Madsen and Larsen 1987) are

```
∂η/∂t + (1/n) ∇·Q = 0
∂Q/∂t + c c_g ∇η  = −D Q
```

The field stores complex amplitudes, η = Re{Z e^(−iωt)} and Q = Re{P e^(−iωt)}, and steps them in a pseudo time τ:

```
∂Z/∂τ = iω Z − (1/n) ∇·P        − σ (Z − Z_in)
∂P/∂τ = iω P − c c_g ∇Z  − D P  − σ (P − P_in)
```

At rest this is Berkhoff's mild-slope equation, ∇·(c c_g ∇Z) + k² c c_g Z = 0, with breaking loss. Z_in = a e^(i k_far·x) is the incoming plane wave at h_far, and P_in = (c c_g/ω) k_far Z_in is its flux. The component's phase φ is left out here and added in the bake.

- Unknowns: the scattered part, Z − Z_in and P − P_in. The incoming sea costs no memory and stays exact.
- Grid: staggered like water.wgsl, Z in cell centres, P on faces. One kernel updates P, one updates Z, in place in storage buffers. No ping-pong: read_write storage textures exist only for r32 formats, buffers have no such limit. The rotation iω is applied exactly, as a factor e^(iωΔτ).
- Step: Δτ = 0.5 Δx / c_max, about 0.1 s at 2 m (c_max is about 9.8 m/s for 10 s waves at 11.2 m).
- Coefficients per cell and component from the baked floor. k(h) by Newton's method, one WGSL function for the field, the bake and `sea_at`. Today common.wgsl uses the Fenton-McKee estimate (1.5 % off) and longwaves.ts uses Newton; that difference goes.
- Breaking loss D(x): a steep function of the local rms height of all components together against the depth (Battjes and Janssen 1978; Thornton and Guza 1983). A small pass sums |Z|² over the components per cell, every iteration or every few. The lab calibrates it so that the highest crests stay near 0.78 h on a slope.
- Shore: below about 0.5 m of water the field is damped to zero; on land it is zero. In the field the cay is an absorbing beach. So the field never sends the cay's reflection into the beach rim. That reflection is the beach level's job (3.5).
- Sponge: σ grows over the flat outer band, 200-256 m from the origin. At the field's edge the field equals the incoming sea, and the horizon continues it.
- A weak damping everywhere, only if waves trapped around the shelf ring and slow down the convergence.

Resolution. 2 m cells give 13-23 cells per wavelength for the default swell (26-46 m on the shelf). For periods below 5 s the shortest components get 5-8 cells: they run up to 5 % slow and lose up to 20 % in the B-spline. Rim and picture still agree, because both read the same field. If the lab finds it visible, ultra uses 384² at 1.33 m.

Convergence. Transients must leave through the sponge: about 60-120 s of pseudo time, so 600-1200 iterations. Starting from the incoming sea everywhere, or from the previous field, shortens it. Madsen and Larsen factor out e^(−iωt) the same way and step implicitly (ADI), which allows much larger steps. That is the fallback if settling is too slow.

Storage. Scattered Z (vec2f) and P (vec4f) per cell and component: 256² × 12 × 24 B = 19 MB. A settled copy of Z ("shown", 6.3 MB) feeds the bake. Packing with pack2x16float would halve the traffic; the lab decides.

Life cycle:

- Start-up: a full solve while loading, progress 'sea'.
- A change of swell or tide: wait 0.3 s for the slider to rest, solve within a frame budget (3.9), then fade "shown" into the new field over about 2 s. A pure height change starts from the scaled old field.
- Settled: no iterations at all.

### 3.3 What drives it

- Swell. The 12 `LongWaves` components are two narrow swell systems: peak period, height, direction, spreading, peakedness, the groundswell's share, the angle between the systems and the younger swell's peak (below). New: wavenumbers and amplitudes are for h_far. The height setting keeps its meaning, height on the shelf in front of the beach. Per component a_far = a_shelf · sqrt(c_g(2.2 m) / c_g(h_far)), the inverse of linear shoaling (1/1.28 at 7.7 s, 1/0.96 at 4 s). So the beach keeps its look targets, up to what refraction and the bar change.
- The spectrum (still 12 components, no new setting). The earlier spectrum had one carrier with 85 % of the energy and 11 small components; every crest ran straight along the whole beach. Now two swell systems from two storms:
  - the groundswell, one long-crested component at the peak period with `regular` = 90 % of the energy. Swell that has travelled far has s_max 75 and more (Goda); its crests run for hundreds of metres;
  - a younger swell, 11 components of equal energy: JONSWAP with γ = 7 between 0.85 and 1.25 times its own peak (equal-energy quantiles), its peak at `youngPeak` = 1.15 times the groundswell's frequency. Its spread is cos²ˢ((θ − θ_m)/2), with Mitsuyasu's s(f) = s_max (f/f_p)^5 below and (f/f_p)^-2.5 above its peak, s_max = 25 (Goda: 10 wind sea, 25 young swell, 75 old swell). The directions are stratified quantiles, paired with the frequencies by a golden-ratio permutation;
  - the two cross at `crossing` = 45°, one on each side of the direction setting, which stays their mean weighted by energy: the groundswell 4.5° more oblique, the younger swell 40.5° less. Within 0.05 rad of the normal the two close up and change sides smoothly. No component comes in more than 45° off the normal; the younger swell's spread is narrowed to fit (default: +14° to +45°).
  - What it does. The crests of the two systems meet and miss along the beach, so a crest stands about a third higher in one place and lower in the next. It arrives earlier where it is high and breaks there first. The pattern repeats about every 40 m: 2π/Δk_y, with Δk_y the difference of k sin θ of the two systems. The periods differ, so the pattern moves along the beach at about 1 m/s (Δω/Δk_y), and the next wave breaks first somewhere else. At one place the waves swell and ebb about every 44 s, 5-6 waves.
  - Why so. Short crests and lulls are the same thing seen two ways. Components around one peak give a Rician envelope: the more energy they take from the carrier, the more the crest varies along the beach, but also the more small waves and long lulls come at one place. The first try (core 50 %, rest around the same peak, 20° apart) gave a quarter of the waves below half of H_s and lulls of up to 12 waves, with a period std of 0.7 s at one place, where the target is 7.7 ± 0.3 s (look-targets 4 and 7.2). A second system with its own peak beats faster instead: its lulls last 2-4 waves at most. Its large angle, not its energy, staggers the crests.
  - Measured in the solver (look-targets 7.2, 300 s, where the earlier spectrum is called "single carrier" and the first try "short-crested"). The crest arrival along 30 m of beach, the part that changes from wave to wave: 0.11 s with the earlier spectrum, 0.45 s now (first try 0.36-0.50 s). The crest height along the beach varies 0.12-0.16 (earlier 0.03-0.05). Below half of H_s: 8 % of the waves (earlier 14 %). Period std 0.30 s (earlier 0.31 s). Every wave breaks at every place, 9.6 m out. The cost is the same.
  - The sum of the amplitudes is 0.706 H_s, as the earlier spectrum's 0.712 H_s. The first try had 1.08 H_s, which raised the drive of `SEA_BREAKING` by half (sea-field 5). The highest wave, crest to trough, is 1.1-1.2 H_s, in an hour on the CPU and in 5 minutes in the solver (earlier 1.4-1.5 H_s). That is inside the Courant budget of `Water` (0.9 H + 0.3 m).
  - Options for the look: `regular` 0.85 staggers more (moving arrival 0.55-0.64 s, height variation 0.15-0.20) at the cost of 15 % small waves, 18 lulls an hour and a period std of 0.42 s. `regular` 0.8 would give about 17 % and 0.6 s (CPU estimate).
  - For step 4. The directions are far-floor directions. Refraction over straight contours keeps k sin θ, so the length of the pattern along the beach stays 2π/Δk_y, but with k_y taken over the far floor. There k is about half the shelf's at 7.7 s. With today's angles taken there, the pattern on the shelf grows from 41 m to 80 m and the crests get longer again. To keep it near 45 m, the far floor needs about 90° between the systems: the groundswell at about −30°, the younger swell at about +60°. They reach the shelf at about −14° and +27°. `LIMIT` (45°) must then allow up to about 75° on the far floor. After refraction nothing reaches the shelf more than about 30° off the normal (33° for the shortest component; sin θ_shelf = sin θ_far · k_far / k_shelf). Step 4 must re-measure look-targets 7.2. `SEA_BREAKING` and the bar use 2 Σ|Z|; with this swell the bar check fails at tide −0.5 m, and 0.8-1 m do not converge (sea-field 5).
- Phases. φ_i − ω_i t is formed on the CPU in double precision and wrapped. Only the result goes to the GPU, for the bake and the horizon. Today `w.z * time` runs in f32: after an hour it is good to about 2·10⁻⁴ rad, and it gets worse.
- Wind. Unchanged. The FFT sea is local and not refracted; `ocean_attenuation` takes its depth from the field. Whitecaps stay FFT. The field holds no wind sea.
- Tide. Sea level changes the depth, so it re-solves the field. The tide is a setting today, not a clock.
- Ramp. `swellGain` scales the bake, as it scales the formula today.

### 3.4 Every frame: the bake and `sea_at()`

A pass 'sea' runs before `water.step`. It sums the components on the field grid, for the time at which the water step will end (Water exposes its step plan: substeps and dt).

- A, rgba32float: Re z, Im z, depth-mean velocity U, V. z = Σ Z_i e^(i(φ_i − ω_i t)) is the sea and its quadrature, as in `swell_at`. The velocity is U = Σ Re{−i (ω_i/k_i²) ∇Z_i e^(i(φ_i − ω_i t))} / h, the linear flux divided by the depth.
- B, rgba16float: ∇Re z and ∇Im z.
- C, rgba16float: |∇Re z|² (for the slope variance that coarser mips lose), ∂η/∂t, far foam, breaking.
- All with mips. A keeps two slices, this frame's and the last frame's, so the rim can interpolate its substeps in time.

`sea_at(xz, footprint)` is one WGSL library, shared word for word by the solver's rim and the materials. Textures come in as parameters. It:

1. samples A, B and C with the B-spline of `sample_smooth`, or at the mip the footprint asks for, as `water_level_at` does for the beach;
2. takes |z| and arg z as the local wave and gives it the cnoidal profile for the local depth and the carrying wave's k(h). Harmonics fade with the footprint, as now;
3. caps crests at γh (γ about 0.78). These are the crests that break;
4. returns elevation, slope, lost slope variance, velocity (linear part plus bound harmonics along the local direction), rising water and foam;
5. outside the field, and blended in over the sponge band, evaluates the incoming plane waves directly, filtered per component. There field and plane waves are the same sea.

Rim and renderer read the same textures through the same function at the same time. That keeps the seam exact by construction, as today.

### 3.5 Handover

Beach from sea, one-way, in today's zone:

- `continuity()` calls `sea_at(p, 0)` instead of `swell_at(...) * swell_shelter(...)`. A is interpolated between its two slices by substep. u is sampled at p + (dx/2, 0), v at p + (0, dx/2). h goes to seaLevel + η − bed, as now.
- Exchanged: η, U, V. In the foam pass the beach foam relaxes towards the far foam with the same weight, so a wave broken on the bar keeps its foam when it enters.
- The zone (6 m, 3 field cells) and the render blend (outer 3 m) stay as they are.
- Phase: same function, same clock, same gain, same floor in the zone (the field bakes island_height there).
- Energy: the zone imposes the field's flux. Inside, the non-dispersive solver runs a few per cent fast, as today. `SWELL_PEAK` stays for that.
- The lee is computed once, by the field. `swell_shelter` goes in the same change, or the lee counts twice.
- The cay is not counted twice: the field absorbs at its shore and sends no reflection into the zone. The beach level makes the real reflection, and the zone swallows it.

Why one-way: a sandy beach reflects a few per cent at most. A stationary field cannot take feedback. Two-way nesting (Choi et al. 2022) needs a dynamic coarse level with matching numerics. The price: rings from a splash near the edge die in the zone instead of running out to sea.

If the zone reflects too much: it pulls everything towards the target over 6 m, a sixth of a 35 m wave. If step 7 measures more than about 10 % reflection, relax only the incoming characteristic u_n − sqrt(g/h) η towards the field, and open the edge with a Flather condition, u_n = u_n,sea + sqrt(g/h) (η − η_sea), with n the outward normal. Outgoing waves then leave.

Horizon from sea: in the sponge band the floor is flat and the scattered part is damped. So the field equals the plane waves there, and the renderer blends over the band.

### 3.6 Breaking and foam far out

- Where on average: the breaking loss D(x) of the solve. It also lowers the waves behind the bar, since their energy is gone.
- Which crests: the cap in `sea_at`. Only the highest crests of a set reach γh.
- Foam: a far-foam field (256², r32float, updated in place in the bake): F ← F e^(−Δt/τ) + S Δt. S is the crest's excess (2|z| − γh)/h in a window around the crest. The source travels with the crest; the trail stays and fades (τ about 3-5 s, tuned).
- Drawing: a far path builds the foam library's `FoamInput` from F, with lace in world space, no drift and no stretch. `foam_surface` and `foam_shade` stay as they are. At 70 m the lace hardly shows; the bright crest line and the trail carry the look.
- Whitecaps: FFT, as now. Optional: a lower whitecap threshold on the swell's forward face.
- Spray and surf sound from the bar: optional, fed by the sum of S (Spray emitters, a SurfSense sector).
- The bar, first proposal: about 70 m off the beach, where the shelf is about 3.5 m deep; crest 1.5 m below datum; one gap. The default swell (waves up to about 0.6 m from trough to crest on the shelf) passes it, also at tide −0.5 m. From a height setting of about 0.8 m the highest crests of a set break there.

### 3.7 Rendering

| Where | Elevation, slope | Depth (FFT damping, cover, absorption) | Foam |
|---|---|---|---|
| Beach square, more than 3 m inside | beach level, as now | beach level | beach foam |
| Outer 3 m of the square | blend beach → `sea_at` (`domain_mask`) | blend | blend beach → far foam |
| Sea field | `sea_at`: bake, cnoidal crests, mip by footprint | sea η − sea floor | far foam |
| Sponge band, 200-256 m | blend bake → plane waves (equal there) | h_far | far foam fades out |
| Beyond, to 13 km | plane waves, filtered per component | h_far | FFT whitecaps only |

FFT wind waves ride on all of it, as now.

- Mesh: `Patches` is unchanged (14 levels to 13.1 km). `water_vertex` and `surface_at` blend in two places instead of one.
- Floor: `bed_far()`, `bed_height()` and `bed_at()` read the baked floor. `water_light()` adds the sea η. The sea-bed mesh (`createSet(140)`) grows only if the bar lies beyond 140 m.
- Ripple modulation outside: rising water from C, the same rule as inside, instead of the global travel direction.
- Motion vectors outside: from the sea velocity, for foam.
- Textures: wrap the sea textures with `filter: 'nearest'` and sample them through the shared linear sampler (three-cookbook 2.8; the device requires float32-filterable). The water fragment goes from 17 to 21 sampled textures (limit 48) and needs no new sampler.
- Frame slot `sea`: field origin xz, inverse extent, h_far. `swellWave` and `swellAmp` stay for the horizon, with k at h_far and the phase from the CPU.
- Caustics, the underwater view and the plants stay inside the square. Optional later: `water_shade()` marching over the sea field for the low sun.

### 3.8 Following the visitor (later, only if needed)

Every place the visitor can stand or swim (30 m soft, 33.5 m hard per axis) lies inside the 72 m square. Flying (up to 170 m out) happens 45-65 m up, where the field is enough. So today's world needs no moving beach level. It needs one when the coast grows or swimming reaches beyond the square.

Then the pattern of `DetailField` (src/sim/sand/DetailField.ts) carries over:

- A window origin in whole tiles of 64 cells. `follow()` with 2.5 tiles of slack; `scroll()` with a move limit per step and a list of (old tile, new tile) moves.
- Toroidal storage: slot = world cell mod N. Stencils wrap instead of clamping. The rim distance is measured from the window's logical edge. Shifting all textures instead would copy about 0.5 GB per move at 2048 (about 1 ms on a 4090).
- The bank becomes the field: cells entering the window start from `sea_at` (h = seaLevel + η − bed, u, v, far foam, drift phases reset). They enter inside the new rim zone, which pulls them onto the field anyway. Water needs no bank, its memory lasts seconds. The sand keeps its own bank, so prints stay.
- Derived textures (surface with its mips, slope, flow, fronts) are rebuilt every frame anyway. The toroidal seam lies at the window edge, inside the zone, where the renderer shows the field.
- Consumers: `domain_uv` and `domain_mask` become window functions fed by a Frame slot. Today they are used in about 110 lines of 34 files under src/, plus literal copies of 72. The sand grid stays on the cay; outside it the bed comes from the sea floor. SolidMap, Probes, SurfSense, Spray, Caustics and the physics maps take the window. Textures are sampled with repeat addressing.
- Variant: a smaller, finer window nested inside the fixed beach level (shallow water in shallow water, the simplest rim), if the aim is detail near the eye rather than reach.

### 3.9 Quality

| | low | medium | high | ultra |
|---|---|---|---|---|
| Sea field | 256² × 2 m, 12 components | same | same | same; 384² × 1.33 m if the lab asks for it |
| Solve budget while a new sea state settles | step 8 decides | 0.3 ms | 0.3 ms | 0.3 ms |
| Settling after a change (estimate) | step 8 | 5-10 s | 3-8 s | 2-4 s |
| Far foam | density only | with lace | with lace | with lace |
| Spray and surf sound from the bar | no | no | optional | optional |

The field is the same on every tier, so every tier sees the same sea at the beach. If step 8 finds the solve too slow on integrated graphics, low shows the plane waves everywhere (the horizon code) and has no field.

### 3.10 Budget

Estimates, to be measured in steps 3 and 8. The solve is bound by memory bandwidth: about 1 TB/s on a 4090, 0.36 TB/s on a 3060.

| Level | Memory | GPU per frame on ultra |
|---|---|---|
| Horizon | none | 12 components per pixel beyond the field, as now, minus the 8-step WKB loop |
| Sea field | about 30 MB: state 19, shown 6.3, bake A (two slices) 2.8, B and C 1.4, floor, foam and breaking loss 0.8 | Settled: bake, mips and foam about 0.03 ms. While settling: up to 0.3 ms more (one iteration moves about 57 MB, about 0.06 ms). Start-up solve: about 35-70 ms, 0.1-0.2 s on a 3060 |
| Beach | about 0.5 GB at 2048, unchanged | water about 0.3 ms, surf 0.2-0.4 ms, unchanged. The rim samples the bake instead of summing 12 cosines: about ±0.02 ms |
| Materials | | Outside the square 3-4 texture reads replace the 12-component sum: about ±0.05 ms |

The big level comes to about 0.1 ms settled and at most 0.4 ms while a new sea state settles. That is within 0.5 ms.

### 3.11 Kilometres (later)

If the floor gets features beyond 0.5 km (a reef, a bank, a headland), add an outer field of the same kind: 512² at 4 m over 2 km. It solves only the components that get at least 8 cells per wavelength at its depths; the others pass as plane waves. It drives the inner field's sponge the way the inner field drives the beach rim: the inner scattered part is then taken against the outer field instead of the plane waves. For tens of kilometres the eikonal plus energy balance pattern (SnapWave) needs no wavelength resolution, at the price of a single-valued phase.

## 4 Alternatives considered

- Plain shallow water as the coarse level: wrong in 5-50 m of water. Crests run too fast and turn into fronts early.
- A dispersive coarse solver: Boussinesq as in Celeris-WebGPU, or shallow water plus Airy waves (Jeschke and Wojtan 2023). Physically the most complete (nonlinear surf on the bar, reflection). But 5-20 times the budget at this size, line solves against the 16 KB workgroup limit, unstable near breaking and at wet-dry, spin-up, time interpolation at the seam, and its own rim needs the field anyway. Kept as an option for a ring between field and beach, if surf on the bar must be dynamic.
- FFT with depth damping (Crest, Unreal, Sea of Thieves, HDRP): no refraction, shoaling or breaking. Mixing FFTs for several depths fails for coherent swell: two phase fields partly cancel.
- Crest's wave equation per clipmap level: no depth physics. Worth copying only as a pattern for an interaction layer.
- Water surface wavelets: no depth effects, random phases.
- Wavefront tracking (Jeschke and Wojtan 2015), fundamental solutions, wave curves: offline or far over budget, hard to maintain.
- iWave and eWave: one depth per propagator.
- Eikonal plus energy balance as the only level: right for kilometres. But the phase is single-valued, so crests kink behind the cay where they should cross; caustics need limiting; and the solver has more parts. Over 0.5 km the mild-slope field is affordable and handles the cay's diffraction. Kept for the outer level (3.11).
- Parabolic mild-slope (Radder 1979; Kirby 1986): one march per component instead of hundreds of iterations, so it settles within a frame or two. But it only carries waves within about 60° of the march direction, needs line solves, and loses waves that wrap around the cay. The fallback if settling time matters more than expected.
- A moving beach level now, replacing the fixed one: a large change for no gain in today's world (3.8).

## 5 Plan

Captures: one run per step at 1280×720 with few views, timings once at the end of a step. Labs: lab/sea (new) and lab/water. Captures go to shots/sea/.

**Step 0: one home for shared numbers.**
- Change: DOMAIN, SHELF_DEPTH, h_far and the cay's centre and axes get one home in TS and are generated into WGSL, as `SHELF_DEPTH` already is. Remove the hand copies: `DOMAIN_SIZE` and `SWELL_DEPTH` in common.wgsl; `ISLAND_CENTRE`, `ISLAND_AXES`, `shelf` and 36.0 in island.wgsl; `under_DOMAIN`; (1, 9.5) in `LongWaves.set` and View.
- Files: src/app/contracts.ts, src/ocean/longwaves.ts, src/render/common.wgsl, src/shaders/island.wgsl, src/render/View.ts, src/render/underwater/*.wgsl, lab/water/tests.ts.
- Verify: tsc, lab/water tests, one capture before and after (beach view, fixed time).
- Accept: captures equal within noise. Grep finds no hand copy of 72, 2.2 or (1, 9.5) in WGSL.

**Step 1: one swell function for rim and picture.**
- Change: one WGSL library (for example `SEA_WGSL` in a new src/ocean/seaSample.ts) with the profile, Newton's k(h) and `sea_at()`. `continuity()` and the materials call it. It still evaluates today's formula (shelter, stretch, gain), so nothing changes on screen. Component data come through one accessor per side: the uniform in the solver, Frame slots in the materials. Phases are formed on the CPU.
- Files: src/ocean/longwaves.ts, src/ocean/seaSample.ts, src/sim/water.wgsl, src/sim/Water.ts, src/render/common.wgsl, src/render/materials/water.wgsl, src/render/materials/surfaces.ts, src/render/View.ts, lab/water/tests.ts.
- Verify: lab/water tests (the copies test becomes a one-source test), captures before and after.
- Accept: captures equal within noise. The profile exists once.

**Step 2: the sea floor.**
- Change: `sea_floor(xz)`. Inside the square it is island_height, unchanged. Outside it is the cay's own shelf by shoreline distance (no square contours), continuous across the square's edge. It has the bar (position, crest depth, gap as parameters) and is flat at h_far = 11.2 m beyond about 190 m from the origin. Baked to r32float, 256² over 512 m. A lab page shows the depth from above and in profiles. The app does not use it yet.
- Files: src/shaders/island.wgsl, new src/ocean/seafloor.wgsl and src/ocean/SeaFloor.ts, new lab/sea/.
- Verify: readback. Inside the square equal to island_height within 1 mm; flat beyond 190 m within 1 mm; no jump above 1 cm at the square's edge; bar crest depth and place as set.
- Accept: these numbers, and natural contours seen from above.

**Step 3: the field solver in the lab.**
- Change: the solver of 3.2 (new src/ocean/sea.wgsl and src/ocean/SeaField.ts) and a test bench with analytic floors in lab/sea.
- Verify:
  - flat floor: the scattered part stays below 10⁻³ of the incoming amplitude;
  - a plane slope from 11.2 to 2.2 m, waves head-on: amplitude within 3 % of energy-flux conservation, phase within 0.1 rad of ∫k dx;
  - the same slope at 30°: direction on the shelf within 2° of Snell's law;
  - diffraction: the elliptic shoal of Berkhoff, Booy and Radder (1982) or Homma's island, within 15 % of the analytic or measured solution along its sections;
  - breaking on a 1:30 slope: highest crest over depth 0.78 ± 0.1;
  - sponge reflection below 5 %;
  - timing at 256² × 12, in f32 and packed f16: ms per iteration, and iterations until the change per iteration falls below 10⁻³.
- Accept: all pass. The step writes down cell size, iteration count and storage precision for step 4.

**Step 4: the field drives rim and picture.**
- Change: `Sea` in World: floor bake, start-up solve with progress 'sea', re-solve on swell and tide settings, fade, and the per-frame bake of 3.4 before `water.step`. `sea_at` reads the bake. `continuity()` interpolates the two slices. `swell_shelter`, the WKB stretch and the shoaling gain go. The horizon uses k and amplitudes at h_far. Frame slot `sea`, wrapped textures, profiler label 'sea'.
- Files: new src/ocean/Sea.ts; src/ocean/sea.wgsl, src/ocean/seaSample.ts, src/ocean/longwaves.ts, src/sim/World.ts, src/sim/Water.ts (bindings, step plan, bind-group keys with the bake's parity), src/sim/water.wgsl, src/render/common.wgsl, src/render/materials/water.wgsl, src/render/materials/surfaces.ts, src/render/View.ts, src/render/Frame.ts, src/app/App.ts, src/app/contracts.ts (`SeaTextures`).
- Verify: a seam test in lab/water (beach against `sea_at` in the outer 3 m of the zone, 60 s, default swell); a 10 min soak with mass drift; captures in one run: waterline towards the sea, dunes towards the lee, 60 m up and 150 m out towards the cay and towards the horizon; one timing run.
- Accept: seam RMS below 1 cm and maximum below 3 cm. No visible seam at the square's edge or the field's edge. Bores before the swash zone 0.25-0.45 m and swell lines as in look-targets 7 and 7.1. Soak stable. 'sea' at most 0.1 ms settled on ultra.

**Step 5: depth from the sea floor everywhere.**
- Change: `bed_far()`, `bed_height()` and `bed_at()` read the baked floor. Depth outside is sea η minus floor, for `ocean_attenuation`, cover and absorption. `water_light()` adds the sea η. `sea_depth_far` and `square_distance` go. Ripple modulation outside uses rising water. The sea-bed mesh reaches the bar.
- Files: src/render/materials/sand.wgsl, src/render/materials/water.wgsl, src/render/common.wgsl, src/shaders/ocean.wgsl, src/render/View.ts.
- Verify: captures from 30-60 m up over the bar and from the waterline.
- Accept: no step in bed colour or wave roughness at the square's edge. The bar shows through clear water from above. The beach view is unchanged.

**Step 6: breaking and foam far out.**
- Change: the crest cap and the breaking source; the far-foam field; the far foam path (`FoamInput` from F); foam handover in the zone (foam pass in surf.wgsl); optional whitecap bias on the forward face.
- Files: src/ocean/sea.wgsl, src/ocean/Sea.ts, src/ocean/seaSample.ts, src/shaders/foam.wgsl, src/render/materials/water.wgsl, src/sim/surf.wgsl, src/sim/Water.ts.
- Verify: lab captures of the bar at the default swell and at 1 m (one run, a few frames per set); a broken wave crossing the square's edge; the field's breaking fraction on the bar.
- Accept: default swell, no foam on the bar. At 1 m, white lines on the highest crests of a set with fading trails. No foam pop at the square's edge.

**Step 7: rim check.**
- Change: measure the zone's reflection with the field-driven rim: outgoing waves from the beach, standing-wave ratio along a line across the zone, today's rim as reference. Only if it is above 10 %: relax only the incoming characteristic and open the edge (Flather, 3.5). Optional in the same step: let the floor run naturally across the edge instead of the forced 2.2 m. Keep at least 2 m at the edge, so the rim stays outside the surf zone at H = 1 m. Then re-check the beach.
- Files: src/sim/water.wgsl, src/sim/Water.ts, lab/water/tests.ts; with the floor change also src/shaders/island.wgsl and src/ocean/seafloor.wgsl.
- Verify: the reflection test; with a changed floor, swash timing and bores against look-targets 4 and 7.
- Accept: reflection at most today's and below 10 %. Beach look unchanged within the look targets.

**Step 8: budget and quality.**
- Change: tier settings in src/app/quality.ts (solve budget, far-foam detail, the low tier's choice). Probes and `Lookup.open()` read the sea outside the square, asynchronously like the beach probes, so a low-flying camera meets the real sea. Check VRAM and texture counts.
- Files: src/app/quality.ts, src/ocean/Sea.ts, src/sim/Probes.ts, src/sim/probes.wgsl, src/physics/Lookup.ts.
- Verify: one timing run per tier at the end; settling time after a change of direction.
- Accept: big level at most 0.5 ms on ultra while settling and about 0.1 ms settled. Beach level as before. Settling at most 5 s on ultra and 15 s on medium.

**Step 9, only when the floor gets features beyond 0.5 km: the outer field (3.11).**
- Files: src/ocean/Sea.ts, src/ocean/sea.wgsl, src/ocean/seafloor.wgsl, lab/sea.
- Verify: the inner field driven by the outer one against the inner field driven by plane waves over a flat outer floor (must be equal); captures at the 256 m edge from the air.
- Accept: no seam at 256 m; big level still within 0.5 ms.

**Step 10, for swimming beyond the square: the moving beach level (3.8), in three parts.**
- 10a: window plumbing. A Frame slot for the beach window; `domain_uv`, `domain_mask` and the other uses of the square (34 files) become window functions; the window stays at the origin. Accept: captures equal.
- 10b: toroidal storage in water.wgsl and surf.wgsl, entering cells from `sea_at`, a lab that moves the window by hand. Accept: lake at rest and the 10 min soak pass while the window moves; no visible step at entering strips.
- 10c: follow and scroll as in `DetailField`; consumers (sand reads, SolidMap, Probes, SurfSense, Spray, Caustics, and the limits in Walker, Controls and Engine). Accept: a swim 100 m out and back shows no seam and no pop; the window keeps the cay's surf zone while the visitor is near the cay.

## 6 Risks and open questions

Risks:

- Settling time. A new swell setting takes seconds to arrive (estimated 2-10 s, longer on low). Remedies: warm start, packed f16, ADI after Madsen and Larsen, or the parabolic march.
- A linear field. No nonlinear shoaling: crests near breaking come out lower than in nature; the cnoidal profile only reshapes them. No harmonics released behind the bar, no set-up. Flanks steeper than about 1:3 break the mild-slope assumption.
- Breaking far out is a cap plus a foam source, not a plunging lip. From the beach at 70 m it should read as a white line. Close by from the air it looks simplified. The remedy costs a dispersive ring (Boussinesq after Celeris-WebGPU) between field and beach.
- Short periods on 2 m cells. Below 5 s the shortest components get 5-8 cells per wavelength: slightly slow and smoothed. Rim and picture still agree.
- The seam. Inside the zone the beach level runs a few per cent fast, as today. Sand moving in the zone changes the floor there; little happens at 2.2 m. Time interpolation between two bake slices errs by about 10⁻⁴ at 60 fps.
- The seam today. From the air (45 m up) a thin dark band shows at times along the inner edge of the blend, 3 m in from the seaward edge, over x = 6-33 m. It is stronger in surf. The earlier spectrum shows it too (surf at tide −0.5 m), so it is not the new swell. The solver's state, flow, drawn surface and slope are smooth across that line, so the blend in render/materials/water.wgsl is the suspect.
- The lee heals inside the sponge band rather than gradually. At 200 m from the cay most of it has healed anyway.
- Trapped waves around the shelf can ring and slow the convergence. A weak global damping fixes it at a small loss.
- The look. Refraction, the lee and the bar change the sea at the beach even with the height conversion. Re-check bores and run-up (look-targets 4 and 7) in step 4. Re-check the crests along the beach (look-targets 7.2): with today's angles on the far floor, refraction doubles the length of their pattern (3.3).
- Rendering. Slope variance from mips instead of the analytic per-component filter can glitter differently near the sponge band; compare in the step 4 captures. 21 of 48 sampled textures; no new sampler if the textures are wrapped 'nearest'.
- Far foam. World-space lace under a travelling source may seem to slide. Check from the air.
- The low tier. The solve may not fit integrated graphics; the horizon path is the fallback.
- CPU readers outside stay flat (8 m deep) until step 8.
- The moving beach level touches about 110 lines in 34 files plus literal copies of 72, the sand bank keyed to the fixed square and the physics maps.

Decisions:

- A bar about 70 m out that breaks only in a big swell.
- Swimming beyond the square, as far as possible: step 10, after steps 4-8.
- Proposals that stand: the height setting stays "height in front of the beach"; a new swell setting may take a few seconds to arrive; no sea-floor features beyond 0.5 km for now (step 9 waits).

## 7 Sources

Wave field and breaking:

- J. C. W. Berkhoff, Computation of combined refraction-diffraction, Proc. 13th ICCE (1972).
- G. J. M. Copeland, A practical alternative to the mild-slope wave equation, Coastal Engineering 9 (1985) 125-149.
- P. A. Madsen and J. Larsen, An efficient finite-difference approach to the mild-slope equation, Coastal Engineering 11 (1987) 329-351.
- J. T. Kirby et al., time-dependent mild-slope models (ICCE 1992): https://www1.udel.edu/kirby/papers/kirby-etal-icce92.pdf
- J. C. W. Berkhoff, N. Booy and A. C. Radder, Verification of numerical wave propagation models for simple harmonic linear water waves, Coastal Engineering 6 (1982) 255-279.
- S. Homma, On the behavior of seismic sea waves around circular island, Geophysical Magazine 21 (1950) 199-208.
- A. C. Radder, On the parabolic equation method for water-wave propagation, J. Fluid Mech. 95 (1979) 159-176.
- J. T. Kirby, Rational approximations in the parabolic equation method for water waves, Coastal Engineering 10 (1986) 355-378.
- J. A. Battjes and J. P. F. M. Janssen, Energy loss and set-up due to breaking of random waves, Proc. 16th ICCE (1978).
- E. B. Thornton and R. T. Guza, Transformation of wave height distribution, J. Geophys. Res. 88 (1983) 5925-5938.
- Mild-slope equation, overview: https://en.wikipedia.org/wiki/Mild-slope_equation

Boundaries and nesting:

- J. Larsen and H. Dancy, Open boundaries in short wave simulations: a new approach, Coastal Engineering 7 (1983) 285-297.
- R. A. Flather, A tidal model of the north-west European continental shelf, Mém. Soc. R. Sci. Liège, 6e série, 10 (1976) 141-164.
- N. G. Jacobsen, D. R. Fuhrman and J. Fredsøe, A wave generation toolbox for the open-source CFD library OpenFoam, Int. J. Numer. Meth. Fluids 70 (2012).
- SWASH user manual (nesting, weakly reflective boundary, sponges): https://swash.sourceforge.io/download/zip/swashuse.pdf
- Choi et al., Two-way nesting for FUNWAVE-TVD (GMD 15, 2022): https://gmd.copernicus.org/articles/15/5441/2022/
- Chentanez and Müller, Real-time simulation of large bodies of water with small scale details (SCA 2010): https://matthias-research.github.io/pages/publications/hfFluid.pdf

Coastal models:

- Roelvink et al., SnapWave (GMD 18, 2025): https://gmd.copernicus.org/articles/18/9469/2025/
- XBeach manual: https://xbeach.readthedocs.io/en/latest/xbeach_manual.html
- Tavakkol and Lynett, Celeris (Computer Physics Communications 217, 2017): https://arxiv.org/abs/1611.05984 ; Celeris-WebGPU: https://github.com/plynett/plynett.github.io

Graphics and games:

- Tessendorf, Simulating Ocean Water: https://jtessen.people.clemson.edu/reports/papers_files/coursenotes2004.pdf ; eWave: https://jtessen.people.clemson.edu/reports/papers_files/ewavealgorithm.pdf
- Jeschke and Wojtan, Generalizing Shallow Water Simulations with Dispersive Surface Waves (SIGGRAPH 2023): https://research-explorer.ista.ac.at/download/14240/14725/2023_ACMToG_Jeschke.pdf
- Jeschke et al., Water Surface Wavelets (SIGGRAPH 2018): https://pub.ista.ac.at/group_wojtan/projects/2018_Jeschke_WaterSurfaceWavelets/WaterSurfaceWavelets.pdf
- Jeschke and Wojtan, Water Wave Animation via Wavefront Parameter Interpolation (ACM TOG 2015): https://pub.ista.ac.at/~wojtan/projects/2015_Jeschke_WWAvWPI/index.html
- Schreck, Hafner and Wojtan, Fundamental Solutions for Water Wave Animation (SIGGRAPH 2019): https://pub.ista.ac.at/group_wojtan/projects/2019_Schreck_FSfWWA/fsww_author_version.pdf
- Skřivan et al., Wave Curves (SIGGRAPH 2020): https://pub.ista.ac.at/group_wojtan/projects/2020_Skrivan_WaveCurves/wave_curves_2020.pdf
- Crest: https://github.com/wave-harmonic/crest (UpdateDynWaves.compute, ShapeCombine.compute); Crest 5, Shallows and Shorelines: https://docs.crest.waveharmonic.com/Manual/Simulation/ShallowsAndShorelines.html
- Atlas, Interactive Water Simulation (GDC 2019): https://gpuopen.com/gdc-presentations/2019/gdc-2019-agtd6-interactive-water-simulation-in-atlas.pdf
- Sea of Thieves (SIGGRAPH 2018 talk): https://history.siggraph.org/wp-content/uploads/2022/09/2018-Talks-Ang_The-Technical-Art-of-Sea-of-Thieves.pdf
- Unity HDRP water, capabilities: https://docs.unity3d.com/Packages/com.unity.render-pipelines.high-definition@17.4/manual/water-capabilities-of-the-water-system.html
