# Sea floor and sea field: lab results

Status: steps 2 and 3 of ocean-scales.md (5), the sea floor and the sea field solver, are built and checked in lab/sea. The app does not use them yet. Numbers were measured on an RTX 5090 (Chrome, D3D12). The solve is deterministic: two runs of the sea states gave the same digits. The bar's crest is 2.0 m deep (first proposed at 1.5 m, then 1.9 m; section 5), h_far follows the tide, the bar never digs, and `lab.runStates()` measures the bar's promises and the spread of the iterations (5).

Files: src/ocean/seafloor.wgsl and SeaFloor.ts (the floor), src/ocean/sea.wgsl and SeaField.ts (the solver), lab/sea (views, sections and every check below; `lab.runBench()`, `lab.runCay()`, `lab.runStates()`, and `lab.view('ratio', { state })` for the map of one sea state).

## 1 For step 4

- Cell size: 2 m. 256 × 256 cells over 512 m, centred on the origin. Every check passes at 2 m. A comparison with 1 m cells (512², the same cell centres, breaking off). The largest |ΔZ| / a in the rim zone is 2.2 % at 7.7 s, 2.0 % at 5.5 s, 6.4 % at 4.1 s, 8.3 % at 4 s and 20 % at 3 s. In the lee it reaches 9 % at 4 s and 61 % at 3 s. So 2 m is fine for periods of 5.5 s and longer. 384² at 1.33 m would only help at the 4 s end of the period setting, whose shortest components lie near 3 s (6 cells per wavelength on the shelf).
- Storage precision: f32. Scattered Z, Px and Pz as vec2f: 24 B per cell and component, 18 MB for 12 components.
  - Packed f16 does not settle. Its change per iteration stalls at 1.6·10⁻² of the amplitude. It is not faster here either (0.027 against 0.028 ms), because the state fits in the cache.
  - Against f32 after 8000 iterations, f16 is off by rms 11 % of the amplitude in open water (largest 55 %) and by rms 8 % in the rim zone. That is up to 3.9 cm summed over the components.
  - It is not a land artefact. The error is small only where losses act (shore, sponge). The rounding of a stored value is the same in every step, so it acts as a steady forcing, and the slowly draining field adds it up.
  - Step 4 or 8 should not try packed f16 again without keeping Z in f32 or rounding without bias.
- Iterations: step 4 iterates until the rule is met, not for a fixed count.
  - The rule: the largest change per iteration, over all cells, is below 10⁻³ of each component's amplitude. Check it with a max reduction every 50 or 100 iterations, read back a frame late.
  - Accuracy: the field it leaves differs from the one after 8000 iterations by at most 3.6 % of a component's amplitude in open water (rms 0.7 %). In the rim zone it is 0.5 %, 0.8 mm summed.
  - Spread: from rest the lab measured 1400 to 4900 iterations with the earlier swell (5). Short periods and high tide settle fastest, low tide slowest: 4000 for the default swell at −0.5 m, 4900 for 1 m.
  - With the current swell (ocean-scales 3.3) the states that hardly break settle in 1000-3300 iterations. 0.8 m and 1 m at tide 0, and 1 m at −0.5 m, never meet the rule: after 12000 iterations the change still swings at 2.6-3.0 % (tide 0) and 0.8 % (−0.5 m) of the amplitude per iteration. With the first try of that swell only 1 m at −0.5 m failed. Where it stalls is not mapped yet (5).
  - The change does not fall evenly; it swings by a factor of about 2 between checks. The default swell meets the rule after 2250 iterations when checked every 50, after 2400 when checked every 100.
  - Budget the frame plan for at least 5000 iterations, and give it a cap with a fallback for states that never settle (above). One iteration of 256² × 12 takes 0.028 ms (breaking every 4th included), so 5000 take 140 ms. At 0.3 ms per frame (10 iterations) and 60 fps that is 8.3 s, above step 8's 5 s on ultra.
  - To measure in step 8: a warm start from the old field (a pure height change scales it), 0.5 ms per frame while settling (4.7 s), and ADI after Madsen and Larsen (ocean-scales 3.2).
- h_far: the depth under the sponge, where the incoming plane waves must be exact.
  - With a tide it is SEA_FAR_DEPTH + seaLevel, the depth seaCells gives the flat band. `seaFarDepth(cells)` returns it.
  - SeaField takes h_far from the cells when `hFar` is left out. A given `hFar` that differs by more than 1 mm is refused; the lab checks that 11.2 m on cells at tide −0.5 m is refused. `seaComponents` needs the same value.
  - The height setting stays the height on the 2.2 m shelf at datum, so a tide changes only the shoaling. For 7.7 s the shelf in front of the beach sees about 6 % more height at −0.5 m and 4 % less at +0.5 m (1D).
- Pseudo time step per component: Δτ = 0.5 Δx / c, c the phase speed in the deepest water of the field (about 0.1 s). The scheme is stable up to 0.6.
- Breaking (`SEA_BREAKING`): updated every 4th iteration, half way each time. D = B ω_p (2 Σ|Z| / (γ h))^10 with γ = 0.78 and B = 0.35, at most 50 1/s. ω_p is the frequency of the component with the largest amplitude.
- Sponge (`SEA_SPONGE`): σ = 2.5 t² 1/s, t from 0 at 200 m to 1 at 256 m from the origin.
- Shore (`SEA_SHORE`): μ = 1 − smoothstep(0, 0.8 m, h), in 1/s, on the total field. Land is h ≤ 0.

## 2 The solver against ocean-scales 3.2

- The kernels step the total field and store only the scattered part. Losses act on the total field, written so that nothing cancels: x_s ← f x_s′ − (1 − f) x_in. The sponge acts on the scattered part only.
- Breaking takes D/2 from Z and D/2 from P, not D from P alone. On P alone the loss changes the wave's impedance and reflects: 5-11 % and a limit cycle in the prototype. Split evenly, it reflects 0.1 % and settles in 800 iterations.
- The shore starts at 0.8 m of water, not 0.5 m. In the prototype the beach reflected 1.5-2 % of linear waves from 0.5 m and at most 0.24 % from 1 m. With 0.8 m and breaking, the 1:30 beach of check 5 reflects 0.1 %.
- Fourth-order staggered differences (27/24, −1/24). With second order the shortest default component (5.7 s, 13 cells per wavelength on the shelf) runs 1 % slow, 0.25 rad per 100 m. With fourth order it is 0.007 rad per 100 m.
- The rotation uses W = 2 sin(ωΔτ/2)/Δτ, and the level update carries the factor W²/ω². So the steady state is Berkhoff's equation exactly, whatever Δτ.
- The incoming wave uses the wavenumber that the stencil turns into k_far exactly (`schemeWavenumber`). Over the flat floor it then solves the discrete equations, and the flat floor makes no scattered part.
- Its phase is kept in integer turns (u32, 2⁻³² of a turn), so it keeps its precision across 512 m.
- Per component the kernels read a storage buffer, not a uniform array (the D3D12 trap).
- g comes from GRAVITY, generated into the kernels as SEA_G.

## 3 The floor (step 2)

- Inside the square, `sea_floor` is island_height, untouched.
- Outside, it is island.wgsl's profile by distance from the shoreline. Near the cay the distance is island_distance. From 30 to 60 m out it turns into the distance to the cay's ellipse seen from afar, which keeps the isobaths round. It deepens as in island.wgsl, completed by 190 m from the origin, and is flat at 11.2 m beyond.
- Over 8 m outside the square the floor runs from the square's edge into that shelf, so there is no step.
- The bar (`SeaBar`, all values are settings): crest 70 m off the shoreline and 2.0 m deep (`DEFAULT_BAR`), 18 m wide to the sea and 12 m to the land. Note 3.6 proposed 1.5 m; section 5 explains 1.9 m and then 2.0 m. It covers the seaward side and wraps round the cay's ends. One gap, 26 m wide, 0.35 rad from −z towards +x. `on: false` removes it and leaves the rest of the floor unchanged.
- The bar never digs. A crest set deeper than the floor at its distance leaves the floor as it is (`min`). A 4 m crest, where the floor is 3.4 m deep, digs nowhere (0 mm) and lifts the seaward flank by at most 4 cm.
- Readback: inside equal to island_height (0 mm, also the baked cells). Flat beyond 190 m within 0.001 mm. Jump at the square's edge 0.003 mm. Crest exactly as set at 70.0 m on six rays (runs with 1.5 and 2.0 m; the check does not depend on the depth). Through the gap equal to the floor without the bar.
- The groove: island.wgsl forces 2.2 m over its last 8 m to the rim. At the cay's ends and in the lee the natural depth there is 1.3-1.7 m. So a groove up to about 0.9 m deep runs along the edge, 8 m in and 8 m out, and the isobaths follow the square there (shots/sea/6-floor-near.png). Just outside the east, west and lee edges, a narrow strip of the natural shelf, about 1.5 m deep, stands out against the 2.2 m moat inside; closed 2 m contours outline it (shots/sea-follow/1-floor-bar.png). Step 5 will show it from the air. It comes from inside the square. If step 7 drops the forced rim, `sea_floor` continues island_height's own profile and groove and strip go.

## 4 Checks (step 3)

| Check | Target | Result |
|---|---|---|
| 1 Flat floor, 256² × 12, 600 iterations | scattered part below 10⁻³ | 1.9·10⁻⁴ |
| 2 Slope 1:25 from 11.2 to 2.2 m, head-on, 5.8, 7.7 and 10 s | amplitude within 3 % of flux conservation, phase within 0.1 rad of ∫k dx | 0.06 %, 0.014 rad |
| 3 The same slope at 29.75° | direction on the shelf within 2° of Snell | 14.22°, off by 0.001° |
| 4 Homma's island, k₀a = 1.32, 512² × 2 m | within 15 % along sections | worst 4.0 % on the ring r = 34 m, 3.9 % along the axis, 1.9 % across the lee at x = 100 m (of each section's peak) |
| 5 Breaking on 1:30 | highest crest over depth 0.78 ± 0.1 | 0.777, for one 1 m wave and for a set of 12 at H_s 1.4 m |
| 6 Sponge, 56 m wide | reflection below 5 % | 0.05, 0.12, 0.18 % at 5.8, 7.7, 10 s |
| 7 Timing, 256² × 12 | ms per iteration, iterations to 10⁻³ | f32: 0.028 ms, 2250 for the default swell (2.0 m crest; 2650 with 1.5 m). f16: 0.027 ms, never (stalls at 1.6·10⁻²) |

Checks 1-6 gave the same numbers after the later changes to the floor (bar depth, h_far with the tide). Check 3 runs on a strip that wraps in z. It does not settle fully (change 6·10⁻⁴ after 6000 iterations). The direction does not depend on that.

## 5 Sea states over the cay (`lab.runStates()`)

The large table further down, after this comparison, was measured with the earlier swell (a carrier with 85 % of the energy, Σa = 0.71 H_s). The comparison measures the same states again (lab.runStates(), same machine) with two later swells. The first try had a long-crested core with 50 % and a short-crested rest around the same peak, Σa = 1.08 H_s. Now there is a groundswell with 90 % and a younger swell at 1.15 f_p, 45° apart, Σa = 0.71 H_s (ocean-scales 3.3). Each cell gives the bar, the share at 0.78 or above, and the iterations ("never": the rule is not met within 12000; the change per iteration at the end in brackets).

| Sea state (bar crest) | Earlier | First try | Now |
|---|---|---|---|
| Default swell, tide −0.5 m (1.9 m) | 0.757, 0, 4000 | 0.836, 2.5 %, 3900 | 0.793, 0.14 %, 3200 |
| The same, 2.0 m crest | 0.695, 0, 4000 | 0.802, 0.5 %, 3900 | 0.756, 0, 3300 |
| The same, 1.8 m crest | 0.796, 1 cell, 4300 | 0.874, 4.9 %, 3900 | 0.820, 0.35 %, 3100 |
| Default swell, tide 0 (1.9 m) | 0.378 on 2.0 m, 0, 2400 | 0.643, 0, 2200 | 0.413, 0, 2200 |
| 0.8 m, tide 0 (1.9 m) | 0.688 on 2.0 m, 0, 2300 | 0.869, 11 %, 2400 | 0.759, 0, never (3.0 %) |
| 1 m, tide 0 (1.9 m) | 0.819, 1.7 %, 2100 | 0.898, 22 %, 2700 | 0.831, 2.1 %, never (2.6 %) |
| 1 m, tide 0 (2.0 m) | 0.793, 0.3 %, 2100 | 0.885, 20 %, 2700 | 0.804, 0.5 %, never (2.7 %) |
| 1 m, tide +0.5 m (1.9 m) | 0.641 on 2.0 m, 0, 1600 | 0.829, 6.2 %, 1500 | 0.683, 0, 1500 |
| 1 m, tide −0.5 m (1.9 m) | 0.893 on 2.0 m, 17 %, 4900 | 0.959, 35 %, never | 0.907, 17 %, never (0.8 %) |
| Default swell, no bar | 0.229 | 0.325 | 0.228 |

- The bar's promise (3.6: the default swell passes the bar also at tide −0.5 m) fails with both new swells on the 1.9 m crest. Now it misses by 0.013: 0.793 on 0.14 % of the bar's cells, D up to 0.34 1/s. Σa is back at the earlier value, and without the bar the default swell gives 0.228 against the earlier 0.229: the rise comes with the bar.
- 1 m still draws its white line: 2.1 % of the bar at tide 0 (earlier 1.7 %), 17 % at −0.5 m (earlier 17 % on the 2.0 m crest).
- With 85 % in the groundswell (the option in ocean-scales 3.3) the default swell reaches 0.809 at −0.5 m (2.0 m crest: 0.777), and the same states never settle.
- The options were:
  - a 2.0 m crest: the default swell passes at −0.5 m with 0.756, a margin of 0.024 as the earlier swell had on 1.9 m. 1 m at tide 0 still breaks on 0.5 % of the bar, so the white line gets thinner;
  - a measure nearer the real highest crest, for `SEA_BREAKING` and the check together, e.g. 2 (|Z₀| + 2.4 √(Σ_{i>0} |Z_i|²)). For this swell's amplitudes it is 0.86 of 2 Σ|Z| (first try 0.79), about 0.68 on the 1.9 m crest at −0.5 m. It changes where the field breaks for every swell, so step 6 tunes again;
  - keep 1.9 m and accept a few breaking cells at the lowest tide.
- Chosen: the 2.0 m crest (`DEFAULT_BAR.crest`). It keeps the bar one on which only a big swell breaks: the default swell stays below 0.78 at every tide (0.756 at −0.5 m), 1 m breaks at tide 0 on 0.5 % and at −0.5 m on 17 % of the bar.
- The states that never settle: 0.8 m and 1 m, at tide 0 and −0.5 m. Holding every direction within 45° did not change them (0.8 m, tide 0: 3.0 % with directions up to +60°, 3.0 % within 45°). Neither did 85 % in the groundswell. The default swell, which hardly breaks, settles in 1000-3300 iterations. So it takes breaking and the younger swell's band (1.03-1.36 f_p at equal amplitude) together. The next step is a map of the per-cell change after 12000 iterations, then a remedy: for example, `SEA_BREAKING` updated more gently, or the rule checked only where the field is used.

Each sea state is solved from rest until the rule of 1 is met (checked every 100 iterations). The highest crest over depth is 2 Σ|Z| / h, the crest when all components meet. Foam starts at γ = 0.78, the source of step 6. "Bar" is the largest value on the cells the bar lifts by more than 0.25 m; "share" is the share of those cells at 0.78 or above.

| Sea state | Crest | Bar | Share | D on the bar, 1/s | Iterations |
|---|---|---|---|---|---|
| Default swell, tide 0 | 2.0 m | 0.378 | 0 | 0.0002 | 2400 |
| Default swell, tide −0.5 m | 2.0 m | 0.695 | 0 | 0.09 | 4000 |
| | 1.9 m | 0.757 | 0 | 0.21 | 4000 |
| | 1.8 m | 0.796 | 1 cell | 0.35 | 4300 |
| Default swell, tide −0.3 m | 1.5 m | 0.808 | 1.1 % | 0.41 | 3800 |
| 0.8 m, tide 0 | 2.0 m | 0.688 | 0 | 0.08 | 2300 |
| 1 m, tide 0 | 2.0 m | 0.793 | 0.3 % | 0.34 | 2100 |
| | 1.9 m | 0.819 | 1.7 % | 0.47 | 2100 |
| | 1.8 m | 0.841 | 5.2 % | 0.61 | 2100 |
| 1 m, tide +0.5 m | 2.0 m | 0.641 | 0 | 0.04 | 1600 |
| 1 m, tide −0.5 m | 2.0 m | 0.893 | 17 % | 1.1 | 4900 |
| Default swell, no bar | none | 0.229 where the bar would be | 0 | 0 | 2100 |
| Period 10 s, tide 0 | 2.0 m | 0.377 | 0 | 0.0002 | 2400 |
| Period 4 s, tide 0 | 2.0 m | 0.346 | 0 | 0.0002 | 1400 |

Why the crest was first set to 1.9 m (with the earlier swell):

- Note 3.6 promises that the default swell passes the bar also at tide −0.5 m, and step 6 wants white lines on the bar at 1 m.
- The first proposal, 1.5 m, breaks the default swell already at −0.3 m tide (0.81 h). At −0.5 m it reaches 0.87 h, with D up to 0.85 1/s.
- 1.8 m still touches 0.78 h on one cell at −0.5 m.
- 1.9 m is the shallowest crest in 0.1 m steps that keeps the default swell below 0.78 h at every tide of the setting. Its margin is small: 0.757 h at −0.5 m.
- At 1 m and tide 0, 1.9 m breaks on 1.7 % of the bar's cells. That is six times as much as 2.0 m, which breaks only in spots at the bar's ends (0.3 %). 1.8 m draws a white line about 70 m long along the seaward crest (5.2 %, shots/sea-follow/6-ratio-1m-crest18.png).
- Note 3.6's "from about 0.8 m" holds only below tide 0. At tide 0 the bar starts to break near 0.9-1 m (2.0 m crest: 0.69 h at 0.8 m).
- At +0.5 m even 1 m passes (0.64 h with the 2.0 m crest). At −0.5 m, 1 m breaks on 17 % of the 2.0 m bar (0.89 h).
- The crest is one number in `DEFAULT_BAR`. Step 6 can move it after its look check: 2.0 m is the safe side, 1.8 m gives the longer lines.

What the field gives at the rim of the square and in the lee. These were measured with the 2.0 m crest. Between 1.8 and 2.0 m the crest does not change these values: front 0.495-0.496 and rim 0.73 at −0.5 m; front 0.687-0.695 and rim 0.755-0.761 at 1 m. "Front" is the seaward rim (|x| < 30 m, −40 < z < −30 m). "Rim" is the largest value in the outer 6 m of the square where h > 1 m. "Lee" is beyond the square (z > 40 m). Today's plane swell gives 2 Σa / (2.2 m + tide), the same everywhere on the shelf.

| Sea state | Front | Rim, at | Lee, at | Today |
|---|---|---|---|---|
| Default swell, tide 0 | 0.367 | 0.52 at (−31, −1), 1.51 m deep: 0.79 m | 0.608 at (33, 67), 2.45 m deep: 1.49 m | 0.272 (0.60 m) |
| The same without the bar | 0.332 | 0.532 | 0.592 at (13, 77) | 0.272 |
| Default swell, tide −0.5 m | 0.495 | 0.73 at (−31, −1), 1.01 m deep | 0.787 at (29, 61), 5 cells at 0.78 or above | 0.352 |
| 1 m, tide 0 | 0.695 | 0.761 | 0.80, 16 cells | 0.647 |
| 1 m, tide −0.5 m | 0.71 | 0.824 | 0.836, 46 cells | 0.838 |
| Period 10 s / 4 s, tide 0 | 0.346 / 0.353 | 0.538 / 0.434 | 0.653 / 0.461 | 0.272 |

## 6 Notes for the next steps

- Settling takes 1400-4900 iterations, not the 600-1200 of 3.2. Waves trapped over the shelf ring leave slowly. Warm starts from the old field were not measured. A weak damping everywhere would change the answer.
- The kernels compute k, n and c c_g by Newton for every face and cell in every iteration. Caching them would cost 9.4 MB. At 0.028 ms it is not needed.
- Step 4, the look at the rim. With the default swell the field raises the highest crest of a set:
  - at the seaward rim to 0.37 h, against 0.27 h for today's plane swell (0.39 h with the 1.5 m crest, 0.33 h without a bar);
  - more at the cay's ends. At the west end (x about −31 m, 1.5 m deep) it reaches 0.52 h, about 0.79 m against today's 0.60 m (0.51 h with the 1.5 m crest, 0.53 h without a bar). There the shelf focuses the waves round the cay's ends, with or without the bar;
  - at 1 m both today and the field come close to breaking: front 0.70 h, ends 0.76 h, against 0.65 h.
  Step 4 should re-check bores and run-up against look-targets 4 and 7 at the seaward rim and at the cay's ends.
- The lee focus. The round shelf works as a lens. It bends what passes the cay's ends into the lee and focuses it about 30 m beyond the square, near (10, 65) and (30, 65).
  - There the highest crest of a set reaches 0.61 h with the default swell at tide 0, about 1.5 m on 2.45 m of water, with or without the bar.
  - At −0.5 m it touches 0.78 h on a few cells (shots/sea-follow/5-ratio-low-tide-near.png). So with the default swell, a little foam in the lee is the only foam at low tide away from the shore.
  - This is the physics of the linear field, not a floor artefact; the floor has no shoal there. Worth a look from the air in steps 4-6.
- Step 6, the foam source. The field's breaking holds the highest crests near γh. So on the 1.9 m bar at 1 m and tide 0, the excess over γh that 3.6 uses as the source is small, up to about 0.04 h. D may carry the white lines better: up to 0.47 1/s there, against about 0.0002 1/s with the default swell (2.0 m crest).
- The current swell components (ocean-scales 3.3). Still 12, so the cost does not change: 0.028 ms per iteration of 256² × 12, 18 MB of f32 state. Three things move:
  - Σ|Z| for the same height stays: 0.706 H_s (earlier 0.712; the first try 1.08). On the bar it rises 5 % at −0.5 m (5).
  - The directions span −14° (groundswell) and +14° to +45° (younger swell) for the default swell (earlier: −22° to +3°). For step 4 they are far-floor directions. Taken there, their difference in k sin θ is about half of today's on the shelf, and refraction keeps it: the pattern along the beach grows from about 40 m to about 80 m (ocean-scales 3.3).
  - The shortest component lies at 1.36 f_p (earlier 1.34 f_p): at the 4 s setting 2.9 s, about 6 cells per wavelength on 2 m cells, as before.
- The swell's directions are now directions over the far floor. Refraction turns them towards the beach: 29.75° offshore became 14.2° on the shelf in check 3. So the direction setting changes its meaning in step 4.
