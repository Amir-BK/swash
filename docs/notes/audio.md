# Audio: targets, the engine, and how close it gets

Target levels, spectra and textures for the sound of a sunny beach with gentle surf: at the water, on the dune, under water and while surfacing. Then the engine that synthesises it, and how close it gets. Everything the engine plays is synthesised live, there are no samples. The engine's numbers are measured on offline renders; the repeatable checks are in `lab/audio/`.

**How to read the numbers**

- dBFS everywhere; "rms" is the power mean of both channels. "0.1 s level" means the rms in windows of 0.1 s, and its 10 %, 50 % and 90 % points describe the wave cycle: quiet tenth, median, loud tenth.
- Band levels are the power inside one band (1/3 octave or octave), not a spectral density.
- **All levels are output levels at volume 1.** The volume law is v squared: the engine default 0.8 plays 3.9 dB below the targets, the settings default 0.7 plays 6.2 dB below them.
- The targets end at 12.5 kHz. Above that the engine is free.

## 1 Targets

### 1.1 Overall and by place

| Place | rms | peak | crest dB | L/R corr |
|---|---|---|---|---|
| surf at the water | -24.4 | -2.9 | 21.4 | 0.44 |
| surf at the water, quieter waves | -26.9 | -5.7 | 21.3 | 0.41 |
| at the water, closest | -21.3 | -3.9 | 17.4 | 0.43 |
| dune, near | -39.2 | -18.3 | 20.9 | 0.26 |
| dune, far | -48.4 | -22.4 | 26.0 | 0.38 |
| dune, quietest | -52.0 | -35.8 | 16.2 | 0.25 |
| under water | -37.0 to -34.6 | -20.3 to -17.3 | 14.3-19.7 | 0.95-0.99 |
| swimming under water | -36.3 to -35.9 | -19.9 to -19.8 | 16.1-16.4 | 0.94-0.96 |
| coming up | -27.5 | -10.3 | 17.2 | 0.00 |

DC stays below 5e-4. The surf is wide and only half correlated, under water it is almost mono.

### 1.2 Spectra

1/3-octave band levels at the octave centres, dBFS:

| Place | 31.5 | 63 | 125 | 250 | 500 | 1k | 2k | 4k | 8k |
|---|---|---|---|---|---|---|---|---|---|
| surf at the water | -45.8 | -41.3 | -39.2 | -35.8 | -35.4 | -36.1 | -38.8 | -42.0 | -46.1 |
| at the water, closest | -41.1 | -37.4 | -35.5 | -32.8 | -32.3 | -33.2 | -36.0 | -39.4 | -43.7 |
| dune, near | -64.8 | -58.4 | -53.8 | -50.3 | -49.7 | -50.5 | -53.5 | -57.2 | -61.6 |
| swimming under water | -60.0 | -53.4 | -49.0 | -45.3 | -45.7 | -52.8 | -65.7 | -80.4 | -95.3 |
| coming up | -63.5 | -56.2 | -51.0 | -44.2 | -36.8 | -37.9 | -38.9 | -43.3 | -46.3 |

Surf is a broad hump around 250-1000 Hz that falls about 3.5 dB per octave above 1 kHz. Under water everything above 700 Hz is gone (about -13 dB per octave beyond 1 kHz), and the level sits 10-12 dB below the surf on land.

### 1.3 Wave cycle

| | surf, quieter waves | surf | dune near | dune far |
|---|---|---|---|---|
| time between waves, s | 5.47 ± 1.58 | 7.02 ± 1.92 | 7.27 ± 1.17 | 9.6 ± 2.4 |
| rise, dB/s | 3.7 | 3.4 | 3.1 | 1.7 |
| fall, dB/s | 4.2 | 4.2 | 3.0 | 1.8 |

0.1 s level percentiles, dBFS:

| | 1 % | 5 % | 10 % | 25 % | 50 % | 75 % | 90 % | 95 % | 99 % |
|---|---|---|---|---|---|---|---|---|---|
| surf | -38.7 | -34.9 | -33.0 | -30.0 | -26.8 | -23.6 | -20.8 | -18.8 | -16.5 |
| dune near | -48.7 | -47.4 | -46.6 | -44.6 | -41.1 | -38.3 | -35.9 | -34.6 | -31.0 |

Loud surf is darker. Change of each octave band per dB of total level, octaves 31.5 Hz to 8 kHz:

| | 31.5 | 63 | 125 | 250 | 500 | 1k | 2k | 4k | 8k |
|---|---|---|---|---|---|---|---|---|---|
| surf | 1.30 | 1.23 | 1.15 | 1.12 | 1.04 | 0.93 | 0.85 | 0.79 | 0.76 |
| dune near | 1.35 | 1.20 | 1.11 | 1.06 | 1.00 | 0.94 | 0.90 | 0.87 | 0.88 |

### 1.4 Width and texture

Real part of the left/right coherence per octave, 31.5 Hz to 8 kHz:

| | 31.5 | 63 | 125 | 250 | 500 | 1k | 2k | 4k | 8k |
|---|---|---|---|---|---|---|---|---|---|
| surf | 1.00 | 0.99 | 0.94 | 0.79 | 0.40 | -0.02 | 0.01 | 0.00 | 0.23 |
| dune, near | 0.99 | 0.97 | 0.90 | 0.67 | 0.07 | -0.20 | 0.03 | 0.00 | 0.12 |
| under water | 1.00 | 1.00 | 1.00 | 0.99 | 0.93 | 0.79 | 0.34 | -0.48 | 0.23 |

On the dune the sea side is brighter: left minus right 0.3, 0.8, 1.8, 2.9, 3.9 dB at 500 Hz to 8 kHz.

Texture of the envelope (10 ms) per octave, 31.5 Hz to 8 kHz. CV is the standard deviation over the mean of the envelope, kurtosis its excess kurtosis. Steady Gaussian noise gives a kurtosis near 0.1-0.5:

| | CV | kurtosis |
|---|---|---|
| surf | .57 .53 .52 .53 .55 .54 .46 .37 .32 | 1.1 0.5 0.3 0.5 1.4 1.7 1.8 4.2 6.5 |
| dune, quietest | .52 .53 .51 .52 .53 .51 .43 .33 .28 | 0.1 0.3 0.1 0.1 0.5 0.6 0.5 0.3 0.2 |

Close surf is mildly impulsive from 500 Hz to 2 kHz and comes in spray bursts at 4-8 kHz; the far surf is plain noise.

### 1.5 Events

Single events rise within 2-12 ms. "bed rms" is the level of the surf around the event.

| Event | peak | bed rms | strongest octaves |
|---|---|---|---|
| stone into water | -6 to -13 | -23 to -36 | 2-8 kHz, broad |
| pebble far into water | -9.0 | -34.6 | 1-8 kHz |
| plop | -19.9 | -35.5 | 250-500 Hz |
| dig / pour | -12 to -17 | -31 | 2-8 kHz |
| wading | -11 to -15 | -33 to -36 | 500 Hz-1 kHz |
| step at the water | -11 to -15 | -31 | 500 Hz-1 kHz |
| dry steps on the dune | -27 to -31 | -46 to -50 | 125-500 Hz |

The event targets in section 3.3 follow from these peaks. Stones knocking, the ball and sand without water have no target of their own; theirs follow from the nearest kind and from the energy the physics reports.

## 2 The engine

### 2.1 Files

| File | Role |
|---|---|
| `src/audio/engine.ts` | `AudioEngine`, the main thread API: context, unlock, volume, mute, pause, visibility, metering |
| `src/audio/bridge.ts` | `AudioBridge` and `ShoreMap`: what one frame of the game means for the ears, distance to the waterline from the baked island |
| `src/audio/node.ts` | `createSynthNode(context, options)`: loads the worklet once per context and creates the node (0 inputs, 1 stereo output) |
| `src/audio/worklet.ts` | `AudioWorkletProcessor` "swash-synth": messages in, `SwashSynth` out, optional meter |
| `src/audio/protocol.ts` | Wire format, `packFrame`, `packEvent`, mix and meter types |
| `src/audio/dsp/synth.ts` | `SwashSynth`: one block of 128 frames from surf, events, bubbles, wind, under water and master |
| `src/audio/dsp/surf.ts` | Eight world-fixed sectors of six-band noise plus separate bubbles |
| `src/audio/dsp/rings.ts` | Pool of damped sinusoids (bubbles, drops, stone modes), Minnaert pitch and decay |
| `src/audio/dsp/bursts.ts` | Pool of filtered noise bursts for the events, voice stealing |
| `src/audio/dsp/events.ts` | The thirteen event kinds, dive and surface detection, lapping water |
| `src/audio/dsp/spatial.ts` | Pose, spherical-head binaural cues, fractional delay |
| `src/audio/dsp/underwater.ts` | Muffling, body resonances, flow noise, bubble streams |
| `src/audio/dsp/wind.ts` | Wind at the ears |
| `src/audio/dsp/master.ts` | Rumble filter, early reflections, look-ahead limiter |
| `src/audio/dsp/random.ts`, `math.ts` | xorshift32 with a normal quantile table, random walks, filter helpers, denormal flush |

### 2.2 Threads and wire format

The main thread packs every frame into a `Float32Array` of 44 floats and every event into 8 floats and posts them to the worklet. `AudioEngine.update` posts at most every 7 ms. Frame layout: x, y, z, forward x, y, z, submersion, sea state, wind, shore distance, dt, unused, then eight sectors of breaking, swash, foam, distance. Event layout: kind index, x, y, z, energy, size, wetness, unused. `packFrame` and `packEvent` replace NaN and missing values with defaults and clamp the rest: sea state 0..1.5 (default 0.4), wind 0..40 m/s (3), shore distance -1000..1000 m (10), sector values 0..4, sector distance 0.3..500 m (20). Unknown event kinds are dropped.

Nothing in the render path allocates by design (V8 still boxes a few doubles, section 4). Results of helpers travel in preallocated objects; walks keep their value in a field; the bubble pool is filled through a `next` object. The only allocation on the audio thread is the meter message, once per 0.1 s and only while metering is on.

### 2.3 One block

1. **Pose.** Position and heading follow the frames with a 22 ms lag; a jump of more than 4 m counts as a cut and is not heard as movement. Speed is the smoothed rate of change.
2. **Surf.** Per sector, the breaking, swash and foam energies are divided by `INPUT`, bent above `HEADROOM` 5, followed with 42 ms attack and 120 ms release, and stretched around a 14 s mean by `CONTRAST` 1.5. Six bands (corners 105, 320, 900, 2400, 6000, 10000 Hz) get the breaking spectrum (darker as the level rises: band exponents 1.22 at the bottom to 0.72 at the top), the swash and foam spectra and the far bed. Inland, sand and dune screen up to -24 dB. Each sector is rendered from its own direction. Close to the water (weight 1 / (1 + (d / 7 m)²)², none beyond about 14 m), part of the energy comes as separate grains:
   - pops: Minnaert f = 3.26 / r, decay after van den Doel;
   - gurgles from the breaking water;
   - trickles that glide;
   - spray ticks.
   A grain peaks at no more than 0.045 at 4 kHz; the ceiling rises as 1/sqrt(f) below 4 kHz and falls as 1/f above it, where the surf is thin and a lone loud tick would read as a digital click.
3. **Events.** Ten slots; level flat within 1.5 m, then 1/r, silent beyond 120 m. Each kind is built from noise bursts and rings.
   - Stones in water: entry splash, cavity plop, droplets falling back.
   - Sand: a crunch whose brightness drops with moisture.
   - Stones: modal knocks.
   - Steps: dry squeak, wet slap, shallow splash.
   - Digging and pouring: grain showers.
   - Wading: a long swish.
   - Ball: a skin with six modes.
   - Diving and surfacing.
   The engine plays dive and surface itself when the ears cross the surface: hysteresis 0.35 / 0.65, at most once per 0.5 s, silent after a cut. An app that also sends them is deduplicated. Water laps at the ears while floating. Piles of events are thinned.
4. **Bursts and rings.** At most 56 bursts (stolen with a 3 ms fade above 44); rings: 320 for the surf, 288 for the events, 160 under water. A full pool refuses unimportant rings and replaces the quietest for important ones.
5. **Wind.** Pressure noise proportional to speed squared (0.00052 at 1 m/s). Blows from the open sea (-Z), so it changes with heading.
6. **Under water** (smoothed submersion):
   - a state-variable lowpass slides from 17 kHz to 690 Hz;
   - the world above drops to 0.39 and narrows to 0.2 width;
   - chest and skull resonances at 112 and 231 Hz hum;
   - flow noise pulses with the swimming strokes;
   - strings of bubbles rise past one ear.
7. **Master.**
   - Fade in and out: 1.5 s after the last frame the synth fades to silence.
   - 27 Hz highpass against rumble.
   - Five-tap early reflections per ear, at 0.16 × (1 - 0.6 × submersion).
   - Look-ahead limiter: half a block ahead, ceiling 0.94, soft knee from 0.5.
   - Denormals are flushed at every filter state.

### 2.4 Binaural rendering

The head is a sphere of 8.75 cm (Brown and Duda):
- **Interaural delay**: up to 0.66 ms, applied by a Hermite fractional delay.
- **Head shadow**: a one-pole shelf per ear around 1.25 kHz.
- **Front and back**: told apart by tone, above 750 Hz and 3.2 kHz.

All parameters glide within each block, so turning the head never clicks. Surf comes from eight world-fixed directions, so it stays put while the head turns.

## 3 Calibration

### 3.1 Surf against the real simulation

`INPUT` in `src/audio/dsp/surf.ts` is what `src/sim/SurfSense.ts` delivers for a strong wave at the waterline (breaking 3.6, swash 3.6, foam 6.5). Recalibrate after changes to the surf or SurfSense:

    node tools/shot.mjs --url "/?quality=medium" --size 1280x720 --script lab/audio/sense.mjs --places edge,dune --seconds 40 --dir shots/audio

It settles the swell for 60 s, records the eight sectors at fixed places for the given time, renders them through the synth and prints rms and the 10 / 50 / 90 % points next to the targets. If the edge rms is off by X dB, divide all three INPUT values by 10^(X/10), since the synth follows amplitudes. Repeat once, because HEADROOM bends large values. CONTRAST sets the spread between the quiet and the loud tenth; the target is 12.2 dB at the water.

Measured against the simulation with swell 0.42 m, period 7.7 s, wind 3.2 m/s:

| Place | rms | 10 % | 50 % | 90 % | peak | limiter |
|---|---|---|---|---|---|---|
| edge (-4, 1.7, -2) | -25.1 | -33.6 | -26.9 | -21.4 | -5.2 | 0 dB |
| target, waterline | -24.7 | -33.3 | -27.2 | -21.1 | | |
| dune (1, 3, 9.5) | -40.2 | -43.4 | -40.5 | -38.0 | -23.2 | 0 dB |
| target, dune | -39.2 | -46.6 | -41.1 | -35.9 | | |

The edge is within 0.4 dB everywhere. The dune is about right on average, but its wave cycle is too flat (section 5).

Recorded sectors of an earlier simulation state at seven places, rendered with the final engine. The percentile columns are 0.1 s levels:

| Place | rms | 1 % | 10 % | 25 % | 50 % | 75 % | 90 % | 99 % | crest | L/R corr | limiter low |
|---|---|---|---|---|---|---|---|---|---|---|---|
| target, surf | -24.4 | -38.7 | -33.0 | -30.0 | -26.8 | -23.6 | -20.8 | -16.5 | 21.4 | 0.44 | |
| edge | -24.9 | -37.1 | -32.8 | -30.1 | -27.0 | -24.1 | -21.1 | -17.9 | 20.4 | 0.21 | -0.2 dB |
| calm edge | -25.6 | -44.9 | -37.7 | -34.3 | -27.7 | -23.9 | -21.7 | -18.3 | 21.1 | 0.23 | -0.2 dB |
| rough edge | -23.0 | -32.7 | -30.5 | -28.5 | -25.1 | -21.6 | -19.0 | -16.7 | 18.9 | 0.24 | -0.3 dB |
| in the water | -24.3 | -40.0 | -36.8 | -34.3 | -28.0 | -23.2 | -19.9 | -15.8 | 22.4 | 0.26 | -2.0 dB |
| rough, in the water | -20.7 | -34.1 | -29.5 | -26.7 | -23.3 | -19.6 | -16.7 | -13.0 | 19.6 | 0.30 | -3.7 dB |
| start camera | -28.6 | -39.8 | -35.6 | -33.1 | -30.8 | -27.9 | -24.8 | -21.5 | 20.5 | 0.22 | 0 dB |
| target, dune | -39.2 | -48.7 | -46.6 | -44.6 | -41.1 | -38.3 | -35.9 | -31.0 | 20.9 | 0.26 | |
| island centre | -42.6 | -48.8 | -46.4 | -44.9 | -43.2 | -41.6 | -40.2 | -37.7 | 18.6 | 0.14 | 0 dB |

Edge against the surf target, 1/3 octaves from 25 Hz to 8 kHz: mean -0.71 dB, rms 1.28 dB, worst 2.46 dB. Octave levels, edge then target: 31.5 Hz -42.7/-40.6, 125 Hz -35.5/-34.2, 500 Hz -31.4/-30.8, 1 kHz -31.6/-31.6, 2 kHz -33.6/-34.0, 4 kHz -36.7/-37.2, 8 kHz -40.3/-41.2.

Coherence and texture of the edge against the surf target (octaves 31.5 Hz to 8 kHz):

| | coherence | envelope kurtosis |
|---|---|---|
| target | 1.00 0.99 0.94 0.79 0.40 -0.02 0.01 0.00 0.23 | 1.1 0.5 0.3 0.5 1.4 1.7 1.8 4.2 6.5 |
| engine | 0.98 0.97 0.89 0.64 0.07 -0.22 0.03 -0.03 0.00 | 0.2 0.5 0.9 2.9 5.0 4.0 6.9 2.4 1.0 |

### 3.2 Synthetic beach

`lab/audio/beach.ts` imitates the SurfSense weights, latency and jitter for scenes that need no browser. Its contrast is higher than the real simulation's, and CONTRAST was tuned on the real sectors, so its spread is wider than the target. Use it for the technical checks and for listening, not for the level calibration.

| Scene | rms (target) | 10 / 50 / 90 % (target) | 1/3 octaves from 25 Hz to 10 kHz | L/R corr (target) |
|---|---|---|---|---|
| waterline | -25.9 (-24.7) | -36.1 / -31.5 / -20.9 (-33.3 / -27.2 / -21.1) | -2.4 to +0.6 dB; +1.7 at 12.5 kHz | 0.30 (0.44) |
| dune | -39.9 (-39.2) | -46.0 / -42.6 / -36.0 (-46.6 / -41.1 / -35.9) | -2.1 to +1.9 dB | 0.34 (0.26) |
| under water | -36.7 (-36.4) | -49.5 / -41.1 / -33.9 (-49.3 / -38.5 / -33.3) | ±1.5 dB to 1.6 kHz, then -2 to -8 dB at 2-8 kHz | 0.98 (0.96) |

Modulation depth of the waterline envelope at 0.02-0.06, 0.06-0.12, 0.12-0.25 and 0.25-0.5 Hz: 0.21, 0.33, 0.42, 0.15 against the targets 0.23, 0.22, 0.39, 0.14.

### 3.3 Events against the surf

Every showcase entry is played ten times at its game distance and energy, with the surf off. TRIM per kind in `src/audio/dsp/events.ts`: rock-water 0.83, splash 0.86, rock-sand 0.79, rock-rock 0.95, step-dry 0.47, step-wet 0.86, step-water 0.8, wade 1.05, dig 0.9, pour 1.3, dive 0.51, surface 0.66, ball 0.98.

Columns:
- **peak**: mean peak, with the target after it.
- **loudest 50 ms**: rms of the loudest 50 ms window.
- **above surf**: the event's peak minus the surf rms at the water (-24.4), then its loudest 50 ms minus the surf's median 0.1 s level (-26.8).

| Event | peak (target) | loudest 50 ms | above surf: peak / 50 ms | largest octave deviations |
|---|---|---|---|---|
| pebble into water | -19.6 (-20) | -36.1 | +4.8 / -9.3 | 63-250 Hz -19 to -6 |
| stone into water | -12.0 (-11) | -26.3 | +12.4 / +0.5 | 63 Hz -5, 250 Hz +3 |
| boulder into water | -6.7 (-7) | -20.0 | +17.7 / +6.8 | 125 Hz +7.5, 4 kHz -3 |
| hand into water | -14.3 (-16) | -28.7 | +10.1 / -1.9 | 63-125 Hz -12 to -7 |
| stone on dry sand | -11.2 (-12) | -25.0 | +13.2 / +1.8 | 8-13 kHz +4 to +5 |
| stone on damp sand | -10.3 (-11) | -24.5 | +14.1 / +2.3 | 8-13 kHz +3 to +4 |
| stone on soaked sand | -10.0 (-11) | -24.1 | +14.4 / +2.7 | 8-13 kHz +3 to +5 |
| pebble on sand | -17.7 (-22) | -32.4 | +6.7 / -5.6 | 8-13 kHz +5 to +6 |
| pebbles clack | -16.7 (-15) | -37.3 | +7.7 / -10.5 | 8 kHz -3 |
| boulders knock | -7.4 (-9) | -26.8 | +17.0 / 0.0 | within 3 dB |
| step on dry sand | -25.9 (-26) | -39.5 | -1.5 / -12.7 | 8-13 kHz +5 to +6 |
| step on wet sand | -18.5 (-18) | -34.8 | +5.9 / -8.0 | 63 Hz -4 |
| step in the shallows | -17.4 (-18) | -31.0 | +7.0 / -4.2 | 63 Hz -6 |
| wading | -14.1 (-14) | -26.2 | +10.3 / +0.6 | 63 Hz -8, 4-13 kHz +3 to +4 |
| digging dry | -16.7 (-16) | -31.6 | +7.7 / -4.8 | 63 Hz -11, 1 kHz +4 |
| digging wet | -15.9 (-15) | -29.2 | +8.5 / -2.4 | 63 Hz -8 |
| hand on sand | -28.7 (-28) | -43.4 | -4.3 / -16.6 | 63 Hz -10 |
| pouring dry | -16.2 (-17) | -31.3 | +8.2 / -4.5 | 63-125 Hz -10 to -5 |
| pouring wet | -16.0 (-15) | -29.6 | +8.4 / -2.8 | 63 Hz -6, 13 kHz +3 |
| going under | -8.4 (-9) | -19.9 | +16.0 / +6.9 | 125 Hz -7, 8-13 kHz +4 |
| coming up | -12.6 (-12) | -24.1 | +11.8 / +2.7 | 63-125 Hz -11 to -8 |
| ball on sand | -13.7 (-13) | -25.6 | +10.7 / +1.2 | 8-13 kHz +4 to +5 |
| ball on water | -14.3 (-13) | -26.0 | +10.1 / +0.8 | 500 Hz-2 kHz -3 to -5 |

Peaks spread by 0.6-1.9 dB between repetitions; no two repetitions are the same. A thrown stone is heard 5-18 dB above the surf at its peak, while its body stays near the surf's level. Steps on dry sand and a hand on sand sit below the surf, as the targets ask.

## 4 Technical checks

`node lab/audio/check.mjs` (about 30 s, exit code 1 on failure), all passing:

| Check | Result |
|---|---|
| level waterline | rms -24.4, peak -2.7, left-right 0.10 dB, DC 9e-7 |
| level dune | rms -38.6, peak -14.8, left-right 0.20 dB |
| level under water | rms -37.2, peak -12.7, left-right 0.01 dB |
| clicks while turning, diving, swimming, flying | largest jump 4.9-5.9 times the local level (noise: below 6) |
| event levels | 23 entries between -34.7 and -7.2 dBFS peak |
| stress: 400 hits at once with surf | load 2.9-4.0 % mean, 4.0-5.5 % at 99 %, 455 rings and 56 bursts, peak -1.1 dBFS, limiter -4.1 dB |
| silence | -194 dBFS 19 s after the last frame; cost does not grow |
| broken input (NaN, infinities, huge values) | no invalid sample, peak -3.9 dBFS, still playing |
| sample rates | 44.1 / 48 / 96 kHz within 0.7 dB |
| repeatable | identical per seed, different between seeds |
| bridge | shore distance off by at most 0.02 m including tide, submersion fallback, pause |

Rendered scenes (`node lab/audio/render.mjs all <folder>`):

| Scene | peak | above 0.94 | DC | worst click ratio (s) | waveform repetition | quietest 0.1 s | L-R dB |
|---|---|---|---|---|---|---|---|
| waterline 120 s | 0.628 | 0 | 2e-7 | 5.6 (75.5) | 0.012 | -40.8 | -0.03 |
| dune 90 s | 0.150 | 0 | 1e-7 | 5.2 | 0.018 | -49.4 | +0.05 |
| flight 40 s | 0.138 | 0 | -1e-7 | 5.2 | 0.022 | -48.2 | +2.11 |
| under water 60 s | 0.359 | 0 | -4e-7 | 4.2 | 0.029 | -52.9 | -0.01 |
| dive 24 s | 0.476 | 0 | 1e-6 | 4.3 | 0.031 | -45.1 | +0.28 |
| swim 32 s | 0.622 | 0 | 9e-6 | 5.5 | 0.026 | -45.2 | -0.08 |
| turn 40 s | 0.664 | 0 | 1e-6 | 6.0 (11.2) | 0.019 | -40.8 | -0.00 |
| walk 30 s | 0.611 | 0 | 4e-7 | 5.7 | 0.020 | -50.5 | +1.75 |
| showcase 58.5 s | 0.509 | 0 | 2e-8 | 8.0 (44.0) | 0.017 | -55.9 | -0.18 |

How to read the table:
- **Click ratio**: the largest second difference over its 10 ms rms. Gaussian noise gives 5-6. The showcase maximum is the last grain of "pouring dry" over silence (the surf is off there), a designed tick.
- **Repetition**: the highest normalised autocorrelation of the whitened waveform beyond 50 ms. Nothing repeats.
- **Dead silence**: never; the quietest 0.1 s is -41 to -56 dBFS.
- **Left-right imbalance**: only where the scene is asymmetric. In flight the sea is on one side; in walk the path runs along the water.

Target for the surf: a click ratio of at most 4.4-5.3, median 4.2 per 10 s. Band-limited to 15 kHz, the waterline has a median of 5.3 per 10 s. Before the high grains were capped (section 2.3) it was 5.9, with single ticks up to 7.2.

**CPU.** Share of one core at 48 kHz, node 22, 128-frame blocks:

| Scene | mean | 99th percentile |
|---|---|---|
| plain scenes | 0.9-1.9 % | 1.4-4.4 % |
| stress | 2.9-4.0 % | 4.0-5.5 % |
| 96 kHz | 2.3-3.3 % | |

Through the real worklet in Chrome (OfflineAudioContext, whole graph): 1.2-2.3 %. Single blocks reach 25-165 % of a quantum in node: JIT compilation and collections, once per run.

**Allocation.** None by design. The V8 heap sampler counts 450-550 bytes per block as residue: doubles boxed where TurboFan declines to inline a helper, mostly `Random.normal`. That is 0-1 minor collections per 21 s of sound. Writing `bubbleDecay` out inside `dampLikeBubble` removed 160 bytes per block at the waterline.

**Builds.** Vite bundles the worklet through `import workletUrl from './worklet.ts?worker&url'`:
- In production with base './' it becomes `assets/worklet-<hash>.js` (40 kB, self-contained, no imports), loaded by `new URL('worklet-<hash>.js', import.meta.url)`.
- Verified with the lab page built into a nested folder (`/some/deep/folder/`) and served statically, and with the dev server:
  - `lab/audio/live.mjs` passes in both (locked, running, muted, paused, resumed, closed);
  - offline renders through the dev worklet and through the production worklet are bit-identical;
  - both match node within 2.9e-11.

**In the game.** `lab/audio/app.mjs` wires the engine into the running app with the standalone wiring of section 6 and measures at four places at volume 1:

| Place | shore distance from the map | rms | 10 % | 90 % | peak | limiter |
|---|---|---|---|---|---|---|
| edge (-4, 1.7, -2) | -0.2 m | -24.5 / -25.6 | -31.6 / -33.3 | -21.4 / -22.2 | -7.3 / -6.9 | 0 |
| dune (1, 3, 9.5) | 8.5 m | -39.4 / -38.0 | -42.4 / -42.9 | -38.0 / -35.4 | -23.5 / -21.0 | 0 |
| standing in the water (-4, 1, -6) | -2.3 m | -23.6 / -23.0 | -32.6 / -33.1 | -20.8 / -19.8 | -4.0 / -5.7 | -0.3 dB |
| under water (-4, -0.9, -16), 0.9 m deep | -11.6 m | -40.4 | -50.8 | -35.8 | -22.3 | 0 |

Two runs, 8 s each, about one wave per window. Pause, mute and dispose reach suspended, running and closed as expected. The bridge plus `update` cost 17 µs per frame on the main thread. The shore map is read back and built in 9 ms.

## 5 Known gaps

- **The dune is too steady.** 10 to 90 % spread 5.4 dB against a target of 10.7 dB: the quiet tenth is 3.2 dB too loud, the loud tenth 2.1 dB too soft. The far bed is too strong against the waves at a distance. A likely fix: lower `BED` by about 3 dB and give distant breaking more weight, then check with `sense.mjs --places edge,dune`.
- **Surf is wider than the target in its low mid band.** Coherence at 250 / 500 Hz is 0.64 / 0.07 against 0.79 / 0.40; L/R correlation 0.21 against 0.44 at the edge. The eight sectors decorrelate too early.
- **High surf texture.** Real surf at 4-8 kHz comes in bursts of spray (target envelope kurtosis 4.2 / 6.5). Here it is smooth noise plus single grains (2.4 / 1.0), and the grains still make the waveform spikier than the target (click ratio 5.3 against 4.2).
- **Under water.**
  - 2-8 kHz is 2-8 dB short.
  - Above 2 kHz both ears stay coherent (0.96 against 0.34).
  - Close to breaking waves, the muffled surf reaches -20 dBFS (0.1 s) and -9 dBFS peaks, 6-8 dB above the under-water targets, which hold further from the break.
- **Event spectra.** Splashes and coming up lack 7-19 dB at 63-125 Hz. Dry sand, steps and the ball have 4-6 dB too much at 8-13 kHz. 'Pebble on sand' peaks 4.3 dB above its target. Going under lacks 7 dB at 125 Hz.
- **Wind direction is fixed** (from -Z); the contract has no direction, so `windAngle` is not heard.
- **The shore distance comes from the undisturbed island** (the mean shoreline, shifted for the tide). It ignores dug holes and the run-up of each wave, and saturates at 8.5 m inland, as the baked field does.
- **Lapping while afloat** tests the absolute ear height (below 0.5-0.9 m), not the height above the tide.
- **Allocation residue** of about 500 bytes per block, see section 4.

## 6 Wiring it into the app

`src/main.ts` creates one `AudioEngine` (silent until a gesture unlocks it), passes it to the app with `app.hear(audio)`, and lets the UI's `enableSound` action call `audio.unlock()`; without the UI any `pointerdown` or `keydown` unlocks it.

`App.hear` (`src/app/App.ts`) creates the `AudioBridge`, reads the sand origin back once with `downloadFloats` to build the `ShoreMap`, and applies the `volume` and `sound` settings. After that:
- **Every frame** (`App.listen`, after the camera has moved) calls `ears.update` with the camera pose, the surf sectors, `swellHeight` times the scene's `distantSurf`, wind, sea level, pause state and, in the lagoon, daylight, fauna and fire of the camp. Submersion is `controls.state.submersion` while the controls drive; a held camera and the photo camera use the depth below the surface as the water view measures it (0.25 m = fully under), waves included.
- **Events.** The controls send theirs through their `audio` hook to `audio.trigger`; after each physics step every entry of `physics.events.impacts` goes to `audio.trigger`.
- **Rest and visibility.** `App.rest` suspends the engine while the app rests and resumes it afterwards unless paused; the engine itself goes quiet while the tab is hidden.

Standalone wiring, as `lab/audio/app.mjs` runs it in the live game (any frame hook works; `app.onFrame` here):

```ts
import { AudioBridge, ShoreMap } from './audio/bridge.ts';
import { AudioEngine } from './audio/engine.ts';
import { downloadFloats } from './gpu/download.ts';

const audio = new AudioEngine();
const ears = new AudioBridge(audio);
const origin = app.world.sand.origin;
void downloadFloats(app.gpu.device, origin, 2).then((texels) => { ears.shore = new ShoreMap(texels, origin.width); });
app.settings.on('volume', () => audio.setVolume(app.settings.get('volume')), true);
app.settings.on('sound', () => audio.setMuted(!app.settings.get('sound')), true);
// Browsers start audio only inside a user gesture; unlock() is cheap to repeat.
for (const type of ['pointerdown', 'keydown'] as const) addEventListener(type, () => void audio.unlock(), { capture: true });

const forward = app.view.camera.position.clone();
app.onFrame = (dt) => {
  const { camera } = app.view;
  ears.update({
    dt, position: camera.position, forward: camera.getWorldDirection(forward), sectors: app.surf.sectors,
    swellHeight: app.settings.get('swellHeight'), wind: app.settings.get('wind'), seaLevel: app.world.water.seaLevel, paused: app.paused,
  });
};
```

Call `ears.update` after the simulation step; the sectors are the latest readback either way. If no frame reaches the engine for 1.5 s it fades to silence.

## 7 Lab

| Command | What |
|---|---|
| `npm run dev`, then `/lab/audio/` | Listening room: scenes, every event, mix sliders, spectrogram, the curves of the sea, save as WAV |
| `node lab/audio/check.mjs` | The technical checks of section 4, no browser |
| `node lab/audio/render.mjs <scenes or all> <folder> [seconds] [seed] [json]` | Offline renders to 32-bit float WAV; json: `{"mix": {...}, "rate": 44100, ...scene options}` |
| `node tools/shot.mjs --url lab/audio/ --script lab/audio/live.mjs --size 1280x720 --out shots/audio/live.png` | The live engine in Chrome: unlock, levels, events, mute, pause, dispose |
| `node tools/shot.mjs --url lab/audio/ --script lab/audio/record.mjs --scenes waterline,dune --seconds 60 --dir shots/audio` | Offline renders through the real worklet |
| `node tools/shot.mjs --url "/?quality=medium" --size 1280x720 --script lab/audio/sense.mjs --seconds 40 --dir shots/audio` | Real SurfSense sectors through the synth, against the targets (section 3.1) |
| `node tools/shot.mjs --url "/?quality=medium" --size 1280x720 --script lab/audio/app.mjs --out shots/audio/app.png` | The engine wired into the running game (section 4) |

Captures run muted: Playwright passes `--mute-audio` to headless Chrome, the audio graph and the meter still run.
