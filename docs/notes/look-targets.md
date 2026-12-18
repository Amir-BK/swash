# Look targets: a sunny beach in numbers

Target values for a real beach at low sun on a clear day: light, colour, swash, foam, sand, water and the camera. The engine is tuned to meet them. Section 11 lists where the engine stands, section 12 is the acceptance test for captures.

**How to read the numbers**

- Exposure adapts. Compare only **ratios inside one picture**. "lin" = sRGB decoded to linear, Y = Rec. 709 luminance, r/b = linear red / blue, a hue measure that ignores exposure.
- The values are display values after a tone curve that compresses highlights. Displayed ratios above about 1.5 are larger in the scene.
- Lengths are good to ±8 %, under water to ±12 %. Water depths to ±40 %.
- Angles are in degrees. (e) = a rough estimate, less certain than the rest.

## 1 Test views

Camera setups that show one feature each, for comparing captures with the targets. Vertical FOV 60. Azimuth = sun relative to the view direction, positive to the right. Sun elevation always 10.2.

| View | eye m / pitch / sun azimuth | Look at |
|---|---|---|
| overview into the sun | 1.55 / -14 / +13 | everything at once: lacing, shaded lip, film patches, glitter, damp border |
| film mirror and lobe | 0.89 / -41 / +16 | film with narrow glint next to drained sand with a wide glow, hard ragged border |
| cross-shore moisture | 1.55 / -21 / +58 | dry rippled, border line, damp, film, foam, sea, sky in one profile |
| foam lip on dry sand | 1.5 / -57 / +95 | lip, cast shadow, wet rim, frayed rear edge |
| foam bubbles, thin and thick | 0.9 / straight down | crescents in thin foam, pits in thick foam, lit and shaded |
| bore and foam crest | 1.4 over water / -11 / -98 | puffy lit crest, blue shaded face, shadow on the water ahead |
| dry ripples | 1.57 / -59 / +9 | ripple patches, thin lee lines, mottling |
| holes, water, foam | 1.41 / -43 / +5 | rim, walls, foam caught in holes, prints at three ages |
| shadow edge on foam | 0.90 / -55 / -57 | one shadow edge across sand, foam, water |
| depth colour and caustics | 1.45 over water / -33 / -75 (e) | brown to green to blue, caustic net, foam band |
| rock shadow in water | - / -63 / -128 | shadow removes caustics completely |
| seabed ripples with distance | 0.9 over bed / - / 0 | near green, far blue, ripple perspective |

## 2 Geometry and light

| Quantity | Value |
|---|---|
| Vertical FOV | 60.0 ± 0.6° (91.5° horizontal), constant, no roll |
| Eye height | 1.55 ± 0.12 m standing, 0.90 m crouched, change takes 0.5 s |
| Sun elevation | **10.2 ± 0.1°**. Shadow length = 5.56 x height |
| Sun azimuth | over the sea, 20-50° left of the seaward normal (mean 40). So **every wave front is backlit** |
| In engine axes | direction to the sun (-0.61, 0.18, -0.77) = setting `time` 17.5 |
| Sun ray under water | 42.8° below the horizontal |
| Beach slope | swash zone 3.6-3.7° (1:16), elsewhere 2-2.6°, upper beach 3-5° |

## 3 Colour

### 3.1 Ratios of luminance, one picture

| Ratio | Target | Range |
|---|---|---|
| dry sand shadow / lit | 0.25 | 0.17-0.30 |
| damp / dry | 0.72 | 0.69-0.77 |
| saturated / dry | 0.50 | 0.47-0.55 |
| saturated / damp | 0.78 | 0.76-0.80 |
| under a 1-3 cm sheet / dry, sun behind or beside | 0.33 | 0.27-0.36 |
| closed foam, flat / dry sand | **1.3** | 1.1-1.4 |
| closed foam, facing the sun / dry sand | 2.3 | |
| foam / wet sand beside it | 2.0 | |
| foam / film, foam / thin sheet | 2.2, 3.2-5 | |
| foam shadow / lit | 0.45 | 0.35-0.55 |
| foam shadow / dry sand shadow | 1.05 | |
| granite shadow / lit | 0.23 | |
| bed in rock shadow / lit bed, 15 cm of water | 0.37 | |
| drained sand towards the sun / same sand away | 4.3 | |
| sea at the horizon / sky right above | 0.49 | 0.48-0.50 |

Hue r/b: dry lit 2.1-2.4, damp 2.5-3.6, saturated 3.9-5.5 (wet sand is **more orange**, not just darker), sheet 1.9-2.4, foam lit 1.04-1.36, sand shadow 0.37-0.51, foam shadow 0.32-0.56.

Albedos implied by the lobe fit in 3.4 and these ratios (±30 %): dry 0.30, damp 0.22, saturated 0.15, under sheet 0.10, foam 0.40 flat to 0.65 sun-facing.

### 3.2 Medians

Medians over boxes of one surface. Rows with the same letter under "Exposure" share one exposure and may be divided. A row marked "-" stands alone.

| Surface | Exposure | sRGB | lin | Y | r/b |
|---|---|---|---|---|---|
| dry sand lit | a | 157 135 104 | .337 .242 .138 | .255 | 2.4 |
| dry sand lit | b | 164 142 113 | .371 .270 .165 | .284 | 2.3 |
| dry sand lit | - | 152 132 105 | .314 .231 .141 | .242 | 2.2 |
| dry sand lit, exposure set for shade | c | 204 186 162 | .604 .491 .361 | .506 | 1.7 |
| dry sand shadow | c | 92 111 126 | .107 .159 .209 | .152 | .51 |
| dry sand shadow | d | 42 59 71 | .023 .044 .063 | .041 | .37 |
| damp lit | b | 146 117 85 | .287 .178 .091 | .195 | 3.2 |
| damp lit | - | 159 126 88 | .347 .209 .098 | .230 | 3.6 |
| damp shadow | c | 66 82 95 | .054 .084 .114 | .080 | .47 |
| freshly wet | - | 137 99 60 | .250 .125 .045 | .146 | 5.5 |
| freshly wet | - | 150 115 76 | .305 .171 .072 | .193 | 4.2 |
| moist hole wall, shaded | e | 84 57 37 | .089 .041 .019 | .049 | 4.8 |
| film mirroring sky, 8 m away | a | 139 130 124 | .258 .223 .202 | .229 | 1.3 |
| film mirroring sky | f | 134 135 144 | .238 .242 .279 | .244 | .85 |
| film towards the sun | g | 209 192 162 | .638 .527 .361 | .539 | 1.8 |
| sheet about 3 cm | f | 131 110 90 | .227 .156 .102 | .167 | 2.2 |
| sheet, sun beside | - | 88 73 64 | .098 .067 .051 | .072 | 1.9 |
| foam lit, sunward | - | 206 197 189 | .617 .558 .509 | .567 | 1.2 |
| foam lit | h | 180 178 177 | .456 .445 .440 | .447 | 1.04 |
| foam lit, flat | e | 148 141 135 | .296 .266 .242 | .271 | 1.2 |
| foam shadow | h | 123 137 160 | .198 .250 .352 | .246 | .56 |
| foam shadow | i | 97 114 139 | .120 .168 .258 | .164 | .47 |
| foam shadow | c | 86 113 146 | .093 .165 .287 | .159 | .32 |
| bubble haze over sand | - | 113 100 87 | .165 .127 .095 | .133 | 1.7 |
| water about 15 cm, caustics | j | 138 125 93 | .254 .205 .109 | .209 (p10-90 .14-.35) | 2.3 |
| rock shadow in it | j | 71 81 76 | .063 .082 .072 | .077 | .9 |
| sea at the horizon | a | 115 135 144 | .171 .242 .279 | .230 | .6 |
| sea at the horizon | i | 106 133 149 | .144 .235 .301 | .220 | .5 |
| sky 49° up | - | 53 82 124 | .036 .084 .202 | .082 | .18 |
| horizon below the sun | g | 224 213 186 | .745 .665 .491 | .670 | 1.5 |
| horizon 90° from the sun | a | 138 147 139 | .254 .292 .258 | .281 | 1.0 |
| horizon away from the sun | d | 145 163 161 | .283 .366 .356 | .348 | .8 |
| granite lit, warm stone | a | 193 161 122 | .533 .356 .195 | .382 | 2.7 |
| granite lit, grey stone | c | 195 175 153 | .546 .429 .319 | .446 | 1.7 |
| granite shadow | c | 78 91 108 | .076 .105 .150 | .102 | .51 |
| granite wet | k | 168 156 133 | .392 .332 .235 | .338 | 1.7 |
| granite wet, gloss | k | 186 172 146 | .491 .413 .287 | .420 (p90 .62) | 1.7 |
| under water, bed 1-2 m | - | 118 143 105 | .181 .275 .141 | .245 | 1.3 |
| under water, bed 2-3 m | l | 101 162 136 | .130 .361 .246 | .304 | .5 |
| under water, far | l | 19 89 140 | .007 .100 .262 | .092 | .03 |
| under water, towards the sun | l | 92 167 172 | .107 .386 .413 | .329 | .26 |
| surface from below, total reflection | m | 42 134 129 | .023 .238 .220 | .191 | .10 |
| surface from below, sky window | m | 112 155 196 | .162 .328 .552 | .309 | .29 |

Shallow water at 10, 30 and 60 cm: section 7. There is no target for the zenith.

### 3.3 Sky, lin rgb by elevation

| Elevation | 90° from the sun | away from the sun | 25° beside the sun |
|---|---|---|---|
| 30 | .053 .120 .250 | | |
| 20 | .080 .159 .296 | | |
| 14 | .112 .202 .328 | .150 .254 .386 | |
| 10 | .144 .246 .347 | | .283 .323 .381 |
| 6 / 5 | .198 .301 .356 | .275 .381 .418 | .381 .418 .397 |
| 2 | .301 .352 .332 | | .468 .462 .371 |
| 1 / 0.4 | .319 .352 .305 | .392 .434 .366 | .565 .491 .349 |

Each column shares one exposure. Cloudless. Deep blue falls to pale green-yellow within 10° of the horizon. The horizon is a hard edge of 2.5 px at 1080 lines, with **no haze fade**.

### 3.4 Reflection

| Surface | Value |
|---|---|
| drained but glossy sand | GGX alpha **0.30 ± 0.04** (three.js roughness 0.55), peak 4-5 x diffuse, fit error 12 % |
| water film | mirror, alpha below 0.02, ripple slopes about ±2°; glint 3° wide and 7° tall, broken into flakes |
| sea | slope 0.04-0.06 per axis; glitter column 3.5° wide (3.0-4.7), constant from the horizon to 10° below |

**Film and drained sand swap roles.** Near the feet the film is darker and browner than drained sand (contrast 1.5 beside, 3.1 towards the sun) because it mirrors dark upper sky. Beyond about 5 m it turns into a grey-blue mirror. A film that is bright everywhere looks wrong.

## 4 Swash timing

Twelve single waves of one sea state, as targets for the spread: A1-A6 foam-poor, B1-B3 foam-rich with two crossing fronts, C1-C3 further waves. "Crest" = highest point of the run-up. Foam times count from arrival at a fixed point 0.5 m / 1.0 m below the crest line.

| Wave | Gap s | Front speed m/s at m below crest | Deceleration m/s² | Foam closed s | Foam visible s |
|---|---|---|---|---|---|
| A1 | | | | 0.33 | 1.0 |
| A2 | 8.0 | 1.31 at 1.36 | 0.61 | 0.20 / 0.23 | 0.60 / 1.67 |
| A3 | 7.8 | 1.60 at 1.84 | 0.67 | 0.70 / 0.77 | 2.60 / 1.40 |
| A4 | 7.2 | | | 0.27 | 0.60 |
| A5 | 7.9 | 1.24 at 1.61 | 0.49 | | |
| A6 | 7.4 | 1.65 at 1.97 | 0.66 | 1.23 | 2.37 / 1.83 |
| B1 | | 1.66 at 1.42 | 0.97 | | |
| B2 | 8.0 | 1.05 at 0.83 | 0.68 | 0.83 | 4.13 |
| B3 | 5.7 | | | 1.63 / 0.37 | 5.83 / 2.00 |
| C1 | | 1.46 at 0.84 | 1.20 | 0.27 / 0.20 | 1.20 / 0.73 |
| C2 | 7.7 | 1.93 at 1.60 | 1.05 | 0.13 / 0.23 | 0.70 / 0.87 |
| C3 | 8.1 | 1.73 at 1.09 | 1.38 | | |

| Phase | Value |
|---|---|
| Period | 7.7 ± 0.3 s, very regular; crossing fronts 5.7-9 s |
| Run-up law | v = sqrt(2 a s), s = distance to the crest line, a = 0.6 on 1:16 (gravity 0.48 + friction), up to 1.4 among stones. Parabola fits to 1-5 cm |
| Run-up, last 2-3 m | 2.5-2.7 s |
| Pause | 0.4-0.7 s |
| Backwash | water edge 0.4 m below the crest after 1.0 s, 1.0 m after 2.0 s, 1.5 m after 2.3 s |
| Next front reaches the zone | 4-5 s after the crest |
| Swash zone | 3-3.5 m wide (0.2 m vertical). Crest line varies ±0.3 m, scalloped, bends round stones |
| Foam behind the front | up to 1.5 m/s, catches up and feeds the lip |
| Front height | 6-9 cm on entry, 2-4 cm after 0.3 s, 1-1.3 cm mid-run, 0.5-0.8 cm in the last metre |
| Mirror film after the crest | 2.4 s at the limit, 3.8 s 0.6 m below, 4.7 s 1.2 m below; foam-rich 4.5 / 5.3 / 6.0 s |
| Film edge | retreats 0.2-0.45 m/s, breaks into patches within 1-1.5 s |
| Damp darkening | gone (95 %) 5.8 s after the crest, total 6-7 s, so just before the next wave |

Drying at one point, relative to the same sand before the wave: under water 0.43-0.50, film gone 0.76 for 1.7-2 s, 0.87 at 3.3 s, 0.95 at 5.8 s. That is an exponential return with **tau 2.4 s** after the film has gone.

## 5 Foam

| Quantity | Value |
|---|---|
| Closed band behind the lip | 25-45 cm (10-50) |
| Front edge | under 1 cm wide, rounded lip, **face in its own blue shadow** (25-40 cm wide on entry, 15, then 8 cm), cast shadow ahead, 0.5-1 cm wet rim |
| Rear edge | frays over 10-20 cm: closed, pits, bubble haze, bare sheet |
| Lacing cells | median **17 cm** (14-22), p10-90 11-29, elongation 1.4-1.9. Size stays; walls (about 7 cm) thin out, cover 0.52 to 0.33 in 1.6 s |
| Cover of a drifting patch | exponential, tau 0.8-1.3 s |
| Lip band | cover 0.66-0.71 for 2 s while it runs, then below 0.05 within 1 s of stopping |
| Stretch | backwash 1.6-2.9 x along the flow in 2-3 s, 0.8-1.4 across; in the lip 2-4 x along the front. Strain rate 0.3-0.6 1/s |
| Relief | puffy, 1-3 cm (e), lit by the low sun |
| Small bubbles | 4-7 mm (mean 5), 12 000-15 000 per m², spacing 8 mm |
| Large bubbles | 8-33 mm (median 18-21), 110-130 per m², half spheres |
| In thin foam | bright crescent on the sun side, clear inside, sand visible through it |
| In thick foam | dark pits with a bright rim and shaded core; in shadow blue with light rims |
| At stones | collar of foam, tails of 0.5-1.5 m in the backwash (e) |

### 5.1 From foam density to visible cover

Follow the same patch from the roller into the backwash. The fresh crest has bright mounds. Between them there are thinner bubble rafts. Water shows first in the centres of cells, then through breaks in their walls. The last clusters sit on wet sand. Compare [a retreating wave](https://commons.wikimedia.org/wiki/File:Bubble_Universe.jpg) with [a close view at Karekare](https://commons.wikimedia.org/wiki/File:Bubbles_in_sea_foam_on_Karekare_beach.jpg). [Callaghan et al.](https://journals.ametsoc.org/view/journals/phoc/43/6/jpo-d-12-0148.1.xml) describe the effect of replenishment by bubbles rising from below on foam lifetime.

[Houdini Whitewater](https://www.sidefx.com/docs/houdini/fluid/sopwhitewater) pushes particles apart to open cells. [World of Warships](https://media.gdcvault.com/gdc2018/presentations/Kryachko_Yury_SeaUpToHorizon.pdf#page=88) resolves a density field into detailed cover and relief. Swash packs groups of openings once at load time and carries their pattern in two overlapping phases of the foam drift. The same thickness field controls displacement, exposed bubbles, coverage and self-shadow. When openings get smaller than a pixel, the shader averages the bubble response over the unresolved variation.

The density in the solver measures the amount of foam. In `foam_profile`, extra foam builds up on ridges faster than it fills gaps. At density 1 over water at least 5 cm deep, the mean and standard deviation of the thickness parameter are about 0.86 and 0.54. For a standard normal lace field this gives about 68% fine foam on average, with bubbles still visible in the gaps. This is a shader calibration for `foam_fine`, before bubble walls, lighting and perspective.

Water shows through a single layer of bubbles even when they cover the whole surface ([Whitlock et al., 1982](https://web.gps.caltech.edu/~vijay/Papers/BRDF/whitlock-etal-82.pdf)). In `foam_scatter`, the fine foam returns a larger fraction of light with increasing optical thickness. The shader uses a two-flux approximation scaled to reach the original closed-foam brightness at five scattering lengths. It applies the same response to resolved bubbles and to the table baked for distant foam.

## 6 Sand

| Quantity | Value |
|---|---|
| Dry ripples | wavelength 5-9 cm (8.8, 8.9, 7.3, 4.9, 5.5, 8), height 3-5 mm, dark lee line 1.5-2 cm, contrast 20-40 %, sinuous with forks, **in patches of 0.3-1 m**, flat sand between |
| Seabed ripples | wavelength **28 ± 4 cm**, height about 1.5-2 cm, contrast 1.5-1.8, long straight crests |
| Mottling | ±10 % at 0.3-0.8 m on dry sand |
| Wrack line | dark scalloped line at the dry/damp border, a few cm wide |
| Pebble trails | 7-12 cm long (4-6 pebble diameters), 1.2-2.6 cm wide, 2-3 mm deep, about 5 per m², all parallel and seaward. Renewed by each wave |
| Footprints | 25 cm, 1-2 cm deep, 5 mm rim, toes distinct |
| Print under one swash (3.5 s) | relief contrast falls to **42 %**, toes gone, heel and ball stay as dents; no change between waves. Erosion rate 0.25 per second of flow |
| Scoop (dig click) | ball 15 cm, hole 17 cm |
| Holes | stone imprints 63x23 and 26x38 cm, 8-15 cm deep; trench 15-20 cm with a 5-10 cm rim |
| Walls | 60-75° in moist sand with a crisp rim, serrated every 3-4 cm where dragged; 22-35° when dry |
| Water in holes | only in deep ones near the sea, a dark brown mirror about 8 ± 4 cm below the rim, rises when a wave comes. Foam stays in a hole 2-4 s after it has left the sand around it |
| Small things | pebbles 1.5-2.5 cm, fist-sized stones, a few white shells (e) |
| Film patches | islands 3-8 cm, lobes 15-30 cm, sheets up to 0.8 m; border 1.5-3 cm wide, ragged like a map |
| Grain | 3-5 % luminance noise at 1.5 m distance; hidden under film |

## 7 Water from above

Colour along a line out from the waterline, looking 10-35° down, sky reflection included:

| Depth about cm | 2 | 5 | 9 | 15 | 22 | 30 | 41 | 57 |
|---|---|---|---|---|---|---|---|---|
| sRGB | 119 102 82 | 111 101 80 | 108 104 88 | 104 107 96 | 100 111 104 | 102 120 117 | 100 124 125 | 111 138 141 |
| lin r/g | 1.40 | 1.22 | 1.09 | .95 | .80 | .70 | .63 | .63 |
| lin b/g | .64 | .62 | .71 | .79 | .86 | .95 | 1.02 | 1.05 |

Orange-brown turns green at 15 cm and blue-green at 40 cm, within 5-7 m of the shore. Beyond that the sky reflection dominates: at a grazing angle of 5° it is about .31 .39 .37.

| Quantity | Value |
|---|---|
| Caustic cells | median 18 cm, p10-90 10-28. Growing slowly: 16 cm at 13 cm depth, 18 at 17, 20 at 21. Below 10 cm depth also about 20 cm, but soft and stretched along the crests |
| Caustic contrast | bright lines 1.6-2.1 x median, cells 0.51-0.58 x; lines 1.5-3 cm wide (e) |
| Shadow of stones | flat slate green, **no caustics inside**, sharp edge; 0.37 x lit bed |
| Chop | 0.5-1.0 m within 7 m, 1.1-1.3 m further out, amplitude 1-2 cm |
| Bore before the swash zone | 0.25-0.45 m (uncertain) |
| Open sea | smooth, no whitecaps, swell barely visible |

### 7.1 Swell lines, seen from the waterline

Distances from an eye 1.55 m high at the waterline. They scale with eye height.

| Quantity | Value |
|---|---|
| First readable line | 15-20 m out: a broad dark band, the face turned to the viewer, backlit |
| Lines at once | one clear line beyond the break, at most a second faint one. Further out only faint broad bands and streaks |
| Breaking starts | 8-10 m from an eye at the waterline: the crest turns white first, then the face |
| Broken wave | a foam-covered bore over the last 3-8 m |
| Crest shape | narrow peaked crests over long flat troughs (e) |

### 7.2 Crests along the beach

Eye at the waterline.

| Quantity | Value |
|---|---|
| Crest near the beach | long and continuous: the breaking crest spans 10-20 m and more at 6.5-10 m distance, oblique to the beach |
| Breaking along the crest | starts on one section and runs along the crest at about 10 m/s, an incidence of 12-13° near the break. About 11 m of crest turn white within 0.3 s; the whole visible crest is white 0.5-1 s later |
| Swash fronts | scalloped; they arrive at different angles and places along the beach, crossing fronts in B (section 4) |
| Breaking in patches | white patches at separate places, partly at rocks |
| Far sea | short dark streaks, 5-10 m long at about 32 m, 2-3 m long at 14 m. Faint broad bands and short-crested chop |

The engine, measured in the solver: default swell direction -9°, quality high, 300 s after 30 s of settling. Three swell models were compared:

- single carrier: one long-crested carrier with 85 % of the energy and 11 small components within 13° of it;
- short-crested: a long-crested core with 50 % and 11 short-crested components of equal energy around the same peak, 20° apart;
- two swells (the default): a groundswell with 90 % and a younger swell at 1.15 times its frequency, crossing at 45° (ocean-scales.md 3.3).

"Moving" is what changes from wave to wave. The mean pattern along a line is taken out first; the bathymetry and the stones set that pattern, and it is the same for all three. Lines run parallel to the still waterline, 12, 15 and 18 m out, over 30 m of beach. Rows run over the shelf at z = -20 and -26 m, over 58 m.

| Quantity | Single carrier | Short-crested | Two swells |
|---|---|---|---|
| Crest arrival along the beach, moving part: range over 30 m (median; P90) | 0.11-0.12 s; 0.3 s | 0.36-0.50 s; 1-2 s | 0.43-0.46 s; 0.8-1.0 s |
| Crest height along the beach, moving part (coefficient of variation) | 0.03-0.05 | 0.17-0.19 | 0.12-0.16 |
| Fixed pattern of arrival along the beach (bathymetry, stones) | 1.0-1.5 s | 1.1-1.7 s | 1.1-1.5 s |
| Over the shelf: moving arrival range; height variation; highest / lowest point | 0.1-0.16 s; 0.06-0.07; 1.4-1.5 | 1.1 s; 0.27-0.29; 3.0-3.2 | 0.64 s; 0.16-0.17; 1.8-2.1 |
| Coherence of the crest along the shelf (z = -26) at 20 / 40 m | 0.99 / 0.98 | 0.72 / 0.59 | 0.86 / 0.97 (the pattern repeats every 40 m or so) |
| Waves at one place (z = -20, -26): below half of H_s; runs of 2 or more such waves per hour; longest run | 14 %; 13; 6 | 26 %; 31; 12 | 8 %; 9; 4 |
| Period at one place: std; P10-P90 | 0.31 s; 7.4-7.9 s | 0.72 s; 6.9-8.2 s | 0.30 s; 7.3-8.1 s |
| Highest wave in 5 minutes / H_s | 1.49 | 1.37 | 1.21 |
| Breaking per place (every 0.25 m over 22 m of beach): waves that broke, of 39; waves missed; longest gap | 36; 3.7; 40 s | 36.5; 4.2; 45 s | 39; 1.2; 32 s |
| Where breaking starts, from the still waterline: median; change from wave to wave (std) | 9.6 m; 2.8 m | 9.5 m; 2.0 m | 9.6 m; 0.4 m |
| Break onset along the beach per wave (P10-P90): time; distance out | 1.6 s; 3.8 m | 2.2 s; 4.6 m | 2.0 s; 3.7 m |
| Swash, run-up crests per place in 300 s (39 waves); time between them (median, P25-P75); share in 7-8.5 s | 36; 7.6 s, 7.2-8.0 s; 69 % | 34.5; 7.6 s, 7.2-8.1 s; 67 % | 38.5; 7.5 s, 7.0-8.0 s; 61 % |
| Front 1 m below the crest line: speed; height (median) | 0.99 m/s; 3.6 cm | 0.94 m/s; 3.4 cm | 1.00 m/s; 3.6 cm |

- With two swells, every wave breaks at every place, at nearly the same distance. The crest arrives along the beach with about four times the single carrier's moving offset, about as much as the short-crested model, and it varies in height about three times as much as with the single carrier. The short-crested model had more height variation, but a quarter of its waves were small.
- At one place two swells are as regular as the single carrier (section 4: 7.7 ± 0.3 s): fewer small waves, shorter lulls, lower extremes.
- Section 12: the time between swash crests (7.5 s) and the front speed (1.0 m/s) stay within the acceptance range. The front height comes out 3.6 cm for all three, outside 0.8-2 cm. This probe takes the deepest water within 28 cm behind the edge, not the height at the front itself.
- A variant with 85 % in the groundswell (`regular` 0.85) gives a moving offset of 0.55-0.64 s and a height variation of 0.15-0.20. It also gives 15 % small waves, 18 lulls per hour, a period std of 0.42 s and swash crests within 7-8.5 s for 55 %.
- 60 s are too short for these statistics: a 60 s run holds about 8 waves, 2 of which did not break in the band, and put the median breaking onset at 11.2 m (single carrier) and 7.7 m (short-crested). Over 300 s both break at a median of 9.5-9.6 m.

### 7.3 The moving foam front

Follow a short stretch of a broken wave past the rocks at the waterline. The whole line can stay white, but its face should swell, fold and thin locally. In successive frames the same bulges should move in, with spray peeling off above them. At the toe there should be water showing through. The wake can drift back out to sea while the roller moves in.

- [Haller and Catalán (2009)](https://doi.org/10.1029/2008JC005185) measured a rise in mean brightness from the roller toe to the crest. [Martins et al. (2018)](https://doi.org/10.1029/2017JC013369) tracked changes in the angle and length of individual bores. Even a nearly straight mean front has a fluctuating toe and turbulent surface ([Wang, Leng and Chanson, 2017](https://staff.civil.uq.edu.au/h.chanson/reprints/Wang_Leng_Chanson_eacm_2017.pdf)).
- In [Crest](https://crest.readthedocs.io/en/4.15.1/user/ocean-simulation.html#foam), breaking deposits foam that persists and dissipates. [Houdini Whitewater](https://www.sidefx.com/docs/houdini/fluid/whitewater) derives spray, foam and bubbles from the liquid motion and carries particles with the flow. In Swash the shallow-water jump is only a few cells wide. Emitting everything at that step concentrates the white water at the toe and makes its supply depend on the grid. Dividing the rise there by the slope of the much wider drawn face also launches spray too fast.
- In `src/sim/surf.wgsl`, depth and convergence across the jump drive a roller that travels at the estimated bore speed. Its strength responds over 0.12 s. The face broadens with that strength, with a nominal length of 2.7 jump heights plus 5 cm in developed surf, limited to 1.1 m. Eddies in the moving frame shape the surface and feed air into its forward slope. Foam builds towards the local capacity over 0.05 s. Spray starts on the bulges and inherits the front speed. These are visual scales for the small surf here. The solver still evolves the original water columns.

At the shore, watch where the white water meets the backwash. In [a small breaker at Westport](https://commons.wikimedia.org/wiki/File:Westport,_WA_-_small_wave_breaking_on_shore_01.jpg) the foam reaches down the face in short fingers. [Field measurements at Nha Trang](https://doi.org/10.1016/j.csr.2019.01.009) show the bore steepening against the backwash and collapsing into shallow uprush. [Chentanez and Müller, section 2.4](https://matthias-research.github.io/pages/publications/hfFluid.pdf) use particles for water that leaves the height field.

The returning current used to carry the foam away from its own moving pattern and stretch fresh clusters into streaks. Now the roller carries the surface foam over that current. Its leading edge spills into the shallows ahead of the jump, with the backwash contributing only while there is water to feed the collision. Large bulges follow the centre of the jump. Small folds and young foam overtake them, and spray flies forward in the direction the front travels. As the roller dies the foam drifts with the thin sheet again.

To check the separation, sample the beach on high at 31.50 s along eight cross-shore lines (x = −6.5, −5.75, −5.5, −5.25, −5, −4.75, −4.5, −4 m). Centre the jump on the largest drop in `surfaceBase` across four cells near z = −5.3 m. The shoreward crossing of foam density 0.5 averaged 33 cm behind that centre before and 5 cm ahead afterwards. Over the next 16 frames at 60 Hz it advanced 1.7–4.2 cm per frame, with no backward steps. These distances describe this wave only.

### 7.4 Waves over rock

Watch the split slab at (-2.6, -11) from the beach. The incoming wave should spread over its low shelf, split around the higher part, then spill down the landward side. The rim of the submerged shelf should never show up as a step in the water. A real impact can still throw up water and foam, as in [these flume observations of flow around boulders](https://onlinelibrary.wiley.com/doi/full/10.1002/esp.4870).

Where rock touches sand, the solver uses its top as the bed. Water can cross a step once it clears that bed, as in [Chentanez and Müller, section 2.1.4](https://matthias-research.github.io/pages/publications/hfFluid.pdf). The drawn surface used to extend the surrounding water slowly through the entire rock footprint, even where the solver already had water over it. That left a hollow behind the rising wave. Only exposed rock and runoff thinner than 4 mm now use that extension. Over a wet ledge the breaking face can take up the drop in water depth, while the drop in the bed itself stays in place. The water lab's `stoneSurface` checks both a lake covering a ledge and a sheet spilling off it.

### 7.5 Water under overhangs

Set a boulder down in shallow swash. The water should stay low under its projecting sides as the foot settles. The solids map used to close the gap under the whole boulder at rest, lifting the water there up the sides. Each column now keeps the underside. Where the gap exceeds 3 cm, only the immersed thickness of the resting rock raises the effective bed. Both gravity and flow over a lip use that bed. The water lab's `stoneOverhang` checks for a still waterline through contact and for excess water draining from a filled pocket.

The pressure head can lie inside the stone. The surface pass finds free water below the underside or above the top before smoothing. It uses the same contact test as the solver. In `stoneFilm`, a 5 mm sheet wets the top even where the underside clears the sand by 2 cm. The surface pass extends the current waterline into the rock at the edge, using the previous frame only deeper inside. A sheet spilling off a high ledge no longer pulls the lower surface up to meet it.

Lift a partly immersed stone. The surface follows the pressure head throughout the lift (`stoneLift`) and while the pressure decays after the stone leaves (`stoneWake`). The underside also lets sky occlusion treat an overhang as a roof, spray pass underneath, and the sand simulation and ground probes see exposed sand in the gap.

On the beach at high quality, drop `boulder_turtle` from 22 cm at (-4, -2.1) with yaw 0.12 radians at 29.63 s. One second later the largest drop in `surface.x` from the rock footprint to an adjacent open cell fell from 46 cm to under 4 cm in this view.

## 8 Under water

| Quantity | Value |
|---|---|
| Decay of bed colour with distance | red **0.25 ± 0.04** per m, green 0.02-0.03, blue below 0.02 |
| Bed at 2 / 4 / 8 / 18 m (one exposure) | .157 .313 .181 / .094 .279 .171 / .043 .271 .192 / .015 .210 .187 |
| Far colour | .007-.013 .10-.17 .20-.26; red is gone after 12 m |
| Focused bands in deeper water | 0.6-0.7 m apart, 12-15 cm wide, 2.0-2.3 x median; calm: soft blotches 25-40 cm, 1.4 x |
| Underside | total reflection mirrors the green bed; ragged Snell window with torn islands of sky |
| Stones | algae green below the waterline, caustics run over them |
| Black level | lifted: darkest 0.1 % at Y .088 (above water .011), saturation .56 against .32 |

## 9 Camera and picture

| Quantity | Value |
|---|---|
| Percentiles of Y above water, 0.1 / 1 / 25 / 50 / 75 / 99 / 99.9 | .011 .021 .134 .202 .262 .462 .549: soft shoulder, no crushed blacks, only sun and glints saturate |
| Auto exposure | tau **0.35-0.4 s** towards bright. Lit dry sand settles at Y .25; leaving shade it starts at .51. Log-average of sunny pictures .21-.23 |
| Sun disc on screen | clipped radius 1.4-1.9°, warm halo (r/b 1.25) |
| Halo, Y at 1 / 2 / 3 / 5 / 8 / 13 / 20° from the sun | 1.0 .89 .78 .62 .47 .35 .28 |
| Star | 6 faint rays, clear only on a wet lens |
| Film grain, depth of field, vignette | **none** (temporal noise below 0.5 code values, edges 2-3 px near and far, corners 0.98) |
| Surfacing | 0-0.4 s whole picture blurred; 0.4-1.8 s vertical runs, visible only around the sun and its reflection; clear after 2 s |
| Clipped sun radius after surfacing | 5.4° at 0.7 s, 4.8 at 1.0, 4.2 at 1.3, 3.1 at 1.5, 2.4 at 1.7, 2.0 at 2.0 |

## 10 Movement and interaction

- Walk 1.2-1.5 m/s, brisk 2-2.5, run 4-4.5. Turning: median 5-10° per second, 90 % of the time below 70-100°. Head bob about 1 cm or less.
- Carried stone floats in the middle of the picture 1.6 m ahead (±0.2), 0.2 m above the sand, without hands. It casts a shadow, leaves an imprint when pulled out and a skid groove (43 x 11 cm) when it slides.
- Digging: a click every 0.5 s. Each scoop is a 15 cm ball of sand that flies aside and dissolves into a low mound in 0.5-1 s. Under water it sheds single grains.
- Sand balls can be thrown; they break on rock. A stone thrown into the sea makes a small splash, then rings whose caustics cross the bed; dropped into a water-filled hole it splashes white. Shells can be picked up too.
- Under water the player swims freely at about walking pace (e), digs and carries as on land.

## 11 Engine values against the targets

| Item | Target | Engine |
|---|---|---|
| Golden hour preset | sun 10.2° up | `time` 17.5 (10.3° up, 38° left) |
| Field of view | 60 | 60 (setting `fov`) |
| Eye, crouched | 1.55, 0.90 m | 1.70, 0.90 m (`EYE_HEIGHT`, `CROUCHED` in Walker.ts) |
| Walk, run | 1.2-1.5, 4-4.5 m/s | 1.5, 4.5 m/s (`WALK`, `RUN`) |
| Swell period | 7.7 s | 7.7 s (setting `swellPeriod`) |

When this table was written, the engine's exposure followed towards bright at 2.4 per s (tau 0.42 s), which matches. Two values differed clearly: the foam front was designed at 10-20 cm (target: 6-9 cm on entry, about 1 cm mid-run), and the lagoon water absorbed .34 .066 .024 per m plus scattering (target: total loss .25 .025, below .02).

## 12 Acceptance test for captures

Medians over boxes of at least 100x100 px in one capture.

| Check | Target | Accept |
|---|---|---|
| lit dry sand, sRGB, ordinary sunny picture | 157 135 104 | ±12 each |
| dry shadow / lit; r/b of lit, shadow | 0.25; 2.2, 0.45 | 0.17-0.32; 2.0-2.5, 0.35-0.55 |
| damp / dry, saturated / dry | 0.72, 0.50 | 0.66-0.78, 0.45-0.57 |
| flat closed foam / dry sand | 1.3 | 1.1-1.5 |
| foam shadow / lit | 0.45, r/b below 0.6 | 0.33-0.58 |
| sea / sky at the horizon | 0.49 | 0.45-0.55 |
| darkest 0.1 %, brightest 0.1 % of Y, without sun | .011, .55 | below .02, below .7 |
| time between arrivals | 7.7 s | 7.0-8.5 |
| front speed 1 m below the crest line | 1.1-1.5 m/s | 0.9-1.7 |
| front height 1 m below the crest line | 1-1.3 cm | 0.8-2 |
| closed band, lacing cell | 35, 17 cm | 20-50, 13-22 |
| foam closed, gone at a fixed point | 0.2-1.6 s, 0.6-6 s | same |
| film at the run-up limit, damp darkening | 2.4-4.5 s, 6-7 s | ±1 s |
| print relief after one wave | 42 % | 30-55 % |
| caustic cell at 10-25 cm depth; bright line / median | 18 cm; 1.8 | 13-25; 1.5-2.2 |

## 13 Doubts

- All lengths share one scale, good to 8 %. Speeds and slopes fit g = 9.81 within that range.
- Water depths are the least certain values. The shallow water is greener than absorption alone explains, so either the depths are greater or some scattering adds to it.
- Bore height before the swash zone, foam relief and ripple heights are less certain than the rest.
- No targets for: zenith, dusk, rain, wind-blown sand, exposure recovery from bright to dark.

## 14 Ten things that sell the look, in order of importance

1. **Low warm sun over the sea, long blue shadows.** 10.2° up, shadows 5.6 times the height, lit sand r/b 2.2 against 0.45 in shade. It models every ripple, print, pebble and foam lip.
2. **Wet sand in steps with a hard ragged border.** Dry, damp 0.72, saturated 0.50 and more orange, film. Drained sand glows broadly towards the sun, film shows only a narrow glint.
3. **The foam lip as a body.** Rounded, face in blue shade, cast shadow on the sand ahead, thin wet rim. 6-9 cm shrinking to under 1 cm.
4. **Ballistic swash.** Fast in, slows on a parabola, half a second of rest, accelerating return. Scalloped line, foam carried by the real flow.
5. **The life of foam.** Closed band, 17 cm cells with thinning walls, stretched streaks, bubble haze, gone in 1-5 s. Nothing fades uniformly.
6. **Two sizes of bubbles.** 5 mm by the ten thousand and 20 mm by the hundred; crescents in thin foam, pits in thick foam.
7. **Clear shallows.** Caustic net with cells of 15-20 cm, wiped out inside shadows; brown to green to blue within 7 m.
8. **Traces that stay and react.** Prints with toes that lose 60 % per wave, holes with moist walls, groundwater and trapped foam, fresh trails behind every pebble.
9. **Nothing flat, nothing clean.** Ripple patches, mottling, grain, wrack line, scattered pebbles at every distance.
10. **A quiet, honest picture.** Hard horizon at half the sky's brightness, smooth sky gradient, warm halo, narrow glitter, exposure that follows in 0.4 s, wet lens for 2 s. No grain, no blur, no vignette.
