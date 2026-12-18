# Swash

A beach in real time in the browser. Ocean, surf and sand are simulated on the GPU, with three.js and WebGPU. Waves run up and back, foam, leave swash marks behind and wet the sand. You can dig, throw stones and walk into the water. The sound of the surf is synthesised live from the simulation.

![Swash: surf running up a beach between granite boulders](docs/images/swash.jpg)

*Swash* is the thin sheet of water that runs up the beach after a wave has broken, and back down again.


## This fork: Lonely Island

A fork of [Swash](https://github.com/Zicore/swash) with weather: volumetric cloud formations from [Cloud Lab](https://github.com/lovisdotio/cloud-lab) fill the sky as fields of small heaps, grown ones, towers on the horizon and cirrus above. They take their light from Swash's own atmosphere, fade into its haze, drift with its cloud wind, show in the sea's reflections and cast their shadows on sand, sea, stones and plants. They take the place of Swash's low cumulus (the lagoon's); its thin cirrus stays and draws behind them.

- Code: `src/render/sky/formations.ts` (what stands where, and the drawing loop), `sky_formations` in `src/shaders/sky.wgsl`, the engine in `public/cloudlab`.
- Weather: the Weather setting in the Light group (Clear, Fair, Towers, Squall, Storm), also set by the moods (including Thunderstorm). The recipes and weather profiles are `WEATHERS` and `WEATHER_PROFILES` in `formations.ts`.
- Storms & lightning (`src/render/sky/Storm.ts`, `src/render/sky/storm.wgsl`, `src/audio/dsp/weather.ts`): `Squall` and `Storm` bring an overcast nimbostratus ceiling and dimmed cool slate sky lighting (`sky_storm_deck`), wind gusts, GPU-instanced 3D rain streaks, expanding raindrop ripples on water, rain-wet sand and stone surfaces, raindrops on the lens, forked 3D lightning bolts with multi-stroke flash illumination and cloud-belly glow, lightning glitter on the ocean, and procedural stereo rain with speed-of-sound delayed spatialized thunder.
- Shadows: after each panorama Cloud Lab draws a 32 x 32 map of where the formations stand between the ground and the sun or moon, fine close by and coarse out to 40 km; it travels in the frame uniforms (`frame_cloud` in `src/render/Frame.ts`), so every material reads it without a texture of its own. Spray is not shaded.
- Engine optimizations: shared-memory workgroup tiling in `water.wgsl` (`momentum`, `continuity`), `surf.wgsl` (`foam`, `damp`, `compose`), and `sharpen.wgsl` (`post_cas`); parallel workgroup reduction for `post.wgsl` `meter()`; indexed grids and precomputed Vogel disks in `SunShadow.ts` and `Caustics.ts` (skipping caustics when dark/off); bind-group/view caching and scratch-vector reuse in `Post.ts`, `Lens.ts`, `Spray.ts`, `SolidMap.ts`, `Solids.ts`, `Patches.ts`, `Underwater.ts`, and `View.ts`; early-outs in `ocean.wgsl` (`ocean_blend`, `ocean_gusts`), `frame_cloud`, and shadow lookups; scissored blit/compose and buffer reuse in Cloud Lab (`public/cloudlab/engine/index.mjs`).
- URL: `weather=storm` (or another weather) holds that weather for the visit; `formations=off` for Swash's own sky, `formations=squall` (or another weather) to hold the cloud layout against the setting, `formations=single&cloud=cumulonimbus&seed=4&az=20&dist=40&lift=1&scale=1` for one formation; more in `formations.ts`.
- Console: `swash.app.view.formations` has `status`, `layout` and `rearrange()`; `swash.strike(azimuthDeg?, distanceM?)` triggers a lightning strike immediately and `swash.storm` exposes live storm state.
- Build and serve: `npm run build` (or `npx vite build`) builds into `dist/`, and `python tools/serve-dist.py` serves the build at http://127.0.0.1:5180/.
- Not updated: the sky lab (`lab/sky`) still draws Swash's sky without formations.

## Getting started

Requirements:

- a browser with WebGPU, for example Chrome or Edge from version 113
- Node 22
- Git LFS, since stones, textures and icons live there: run `git lfs install` before cloning

```sh
npm install
npm run dev        # http://localhost:5173
npm run build      # type check, then dist/
npm run preview    # look at dist/
npm run check      # type check only
```

## Controls

You steer as in a first-person game: a click into the picture captures the mouse, after which the mouse looks around without any button held, and the hands work in the middle of the picture, where a small sign shows what a click would do. Esc frees the mouse and opens the pause menu. On a touch screen the gestures stay.

| What | Mouse and keyboard | Touch |
|---|---|---|
| Look around | move the mouse (I J K L) | one finger on sky or sea |
| Walk | W A S D or arrow keys, Shift faster | push with two fingers |
| Walk there | | tap the distant beach |
| Jump, surface / crouch, dive | Space / C | |
| Fly | F, then Space higher and C lower | |
| Zoom in | wheel | pinch |
| Grab, dig, reach into the water | left button | touch and drag |
| Shovel heaps up | hold the right button, or Alt | |
| Throw a stone | take the stone with a click, then hold the button and let go; or hold G and let go | release in motion |
| Tools | 1 hand, 2 shovel, 3 heap up, 4 stick, 5 beach ball, 6 bucket; tool menu: short right click, move the mouse to the tool, left click; or hold Tab, move the mouse, let go | long press on sky or sea |
| Bring a stone | hold B, move the mouse or the arrow keys to a stone (pebble to boulder, each with its weight), let go: it plops down in front of you. Up to 100 stay, then the next one takes the place of the oldest ([docs/notes/spawned-stones.md](docs/notes/spawned-stones.md)). Z (Y on a German keyboard) or the last entry of the menu takes the last one away again, resetting the beach all of them | |
| God mode | settings > Controls: endless strength, any loose stone can be lifted, carried and thrown, however heavy | |
| Shape a ball of sand | press the hand on wet sand and hold briefly; on dry sand it becomes a handful that trickles | |
| Holding | stone, beach ball, ball of sand, handful and bucket float in front of you at the pointer; the wheel or + / - carries stone and bucket further away or closer (bucket 0.7 to 3.2 m), for the ball of sand it changes the size | under the finger |
| Lay a ball of sand down | click: it is laid where the pointer behind it points; with the right button or Alt held it is set into the beach at once | |
| Scoop and pour water | bucket: press where it floats over the water; hold where it floats over the beach | |
| Set the bucket down and take it back | another tool or G sets it down; 6 or a click on it takes it back | |
| Larger / smaller tool, stone further / closer | wheel while working, + / - | |
| Pause, free the mouse | Esc | |
| Settings, photo mode, hide the interface | X, P, H | |
| Show and hide the timings | T | |
| Show and hide the cursor | V | |

The full list is in the help of the app (pause menu > Controls).

### Pause menu

Esc frees the mouse, and so does a switch to another window; the app then stops. The picture stands still, nothing is computed or drawn any more, and the sound fades out. The menu offers Carry on, Settings, Controls, Photo mode and Full screen. Carry on, or a click beside the menu, captures the mouse again. Chrome allows that only about a second after Esc; a click that comes too early gets a note to try again.

The settings keep the world running, so you see what they change. X lies within reach of the left hand on W A S D. Closing them with a click or with X takes you straight back to the beach; with Esc you land in the pause menu, except shortly after a click, because the browser hands the mouse back only on a click or a key press.

### Language

The interface is in English. At the top of the pause menu and of the settings, EN | DE switches the language at once, without reloading the page; whatever is open stays open. The choice is remembered and from the next visit on also applies to the loading screen. `?lang=de` or `?lang=en` applies to one visit only.

### Photo mode

P or the camera button opens the photo mode. Time then stands still, and the camera floats freely. The mouse is free meanwhile, as in the photo modes of big PC games: the bar at the bottom is always in reach, and you look around with the right button held. While it is held the mouse is captured, so the view turns as far as the hand goes, and a frame in the middle of the picture shows the focus point. A strip in the top left corner names the most important keys. The bar at the bottom sets focal length, aperture, shutter, ISO, exposure, white balance, aspect ratio and picture style, with the values of a full-frame camera.

| What | Key |
|---|---|
| Look around | hold the right button and move the mouse; or drag with the left button; I J K L |
| Fly | W A S D, E up, Q down, Shift faster |
| Focus | click on the spot in the picture; F on the middle |
| Focal length / focus | wheel / Shift + wheel |
| Let time run or stop it | Space |
| Slower (1, 1/4, 1/10) / one frame forward | comma / full stop |
| Rule of thirds | G |
| Take the picture | Enter or the shutter button |
| Leave | P or ×: straight back into the game. Esc first closes style and format, then the photo mode; if the browser does not hand the mouse back right away, the pause menu comes |

The photo is saved as a PNG in high resolution, without the interface. Long shutter times average several sub-frames, which makes moving water silky.

### Picture and performance

Under Settings > Graphics; the last three appear under "More":

| Setting | Default | Effect |
|---|---|---|
| Sharpness | 75 % | Sharpens the picture after the anti-aliasing by local contrast: strongly in fine, low-contrast structures such as sand, rock and foam, less at strong edges, without bright or dark fringes, also at glitter and sun. The sun disc and the brightest lights stay as they are. 0 % turns the pass off. Applies to photos as well, so they look as in the viewfinder. About 30 to 40 % match the earlier fixed sharpening. More in [docs/notes/sharpening.md](docs/notes/sharpening.md). |
| Resolution | 100 % | Internal resolution, scaled up to the window size. |
| Adapt resolution | on | Lowers the resolution in two steps down to 75 % while the target frame rate cannot be held for a while, never because of a single hitch, and raises it again as soon as the next step fits safely. Where the browser offers GPU timestamps, it sees whether the graphics card is the limit and leaves the resolution alone when the main processor is. Without timestamps it only sees the intervals between frames and has to try: a step up is taken back at the first late half-second window and tried ever more rarely after that (down to every two minutes); if lowering does not help, because the main processor or a frame rate cap of the browser is the limit, it goes back and does not try again for minutes. `node lab/resolution/check.ts` checks both with artificial frame times. |
| Target frame rate | 60 | 30, 60, 90, 120 frames per second or "Display", as many as the screen shows. The app keeps to it, also on a faster screen: a 240 Hz display at 60 shows every frame for four refreshes, evenly. If the display's rate does not divide by the target (144 Hz at 60), two and three refreshes alternate, exactly 60 on average. If the screen is slower than the target, its rate applies. |
| Show timings | off | Also with T, also with the interface hidden (H). Shows frame rate and frame time, next to it the rate of the display once the adaptation has seen it, the GPU time split into simulation (water, surf, sand, stones, spray, sea, life) and picture (everything else), the CPU time per frame, the internal resolution in percent and pixels, and whether the adaptation is on, with the target frame rate set. Without GPU timestamps the GPU shows dashes. |

## Address parameters

| Parameter | Effect |
|---|---|
| `?quality=low\|medium\|high\|ultra` | quality level; without it the setting applies, by default the app measures the GPU and chooses itself |
| `?lang=de\|en` | language of the interface for this visit; otherwise English, or the one chosen in the switch |
| `?ui=0` | without the interface |
| `?cursor=0` | without the hand cursor |
| `?ego=0` | the mouse as a pointer instead of first-person controls: drag with the right button to look around, a click on the distant beach walks there |
| `?lock=play` | the mouse is captured only inside the page, as always under automation: tests never take the real mouse |
| `?still` | without controls, the picture only |

## Layout

| Folder | Content |
|---|---|
| `src/app` | app, controls, settings, quality levels |
| `src/sim` | water solver (shallow water equations), sand solver (height, wetness, erosion), probes |
| `src/ocean` | wind waves (FFT) and the swell further out |
| `src/render` | sky, water, sand, stones, spray, under water, post-processing |
| `src/physics` | stones and visitor with Rapier, forces from water and sand |
| `src/world` | scenery, stones, plants |
| `src/audio` | sound synthesis in an AudioWorklet |
| `src/ui` | glass interface |
| `lab/` | test benches per module, in the dev server under `/lab/<name>/` |
| `docs/notes` | design notes with sources |
| `tools/shot.mjs` | captures in a headless browser |
| `tools/assets` | offline asset pipeline: stones, shells, driftwood and plants (see [CREDITS.md](CREDITS.md)) |

## Captures

```sh
node tools/shot.mjs --url "/?quality=high" --size 1280x720 --script steps.mjs
```

The tool starts its own Vite server and opens Chrome. It then calls the default function of `steps.mjs` with `{ page, shot, log }`. In the browser, `window.swash` drives the scene, for example with `look(eye, target, fov)`, `play(s)` and `stats()`. Simultaneous captures wait for a free slot (`SWASH_SLOTS`, default 2).

## Publishing

The app is a static site and runs on GitHub Pages:

```sh
npm run publish:pages
```

This builds the state of `main` (not the working folder) in a worktree of its own under `.cache/` and pushes the result to the `gh-pages` branch that Pages serves. The LFS files lie there as real files, since Pages does not serve LFS pointers; the build stops if pointers or `lab/` pages end up in it after all. Requirements: write access to `origin` and the LFS files in local storage (`git lfs pull`). `npm run publish:pages -- <ref>` publishes another state.

## License

The code is released under the [MIT License](LICENSE). Third-party assets and libraries keep their own licences, listed in [CREDITS.md](CREDITS.md).
