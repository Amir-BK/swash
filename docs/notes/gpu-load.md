# Loading without taking the browser down

On a laptop with an NVIDIA Quadro T1000 (Turing, 4 GB) and driver 461.72 from early 2021, Edge 159 went down completely, with all its tabs, while Swash stood at 2 % of its loading bar. Chrome on the same laptop ran Swash on the Intel UHD and loaded, slowly. This note says what Swash did at that moment, why that can end the whole browser, and what it does now.

Code: `src/gpu/kernel.ts` (asynchronous pipelines, start-up work), `src/app/App.ts` (`App.create`), `src/render/View.ts` (`compile`), `src/app/loadGuard.ts` and `src/main.ts` (the guard), `src/gpu/device.ts` (features). Measuring: `tools/gpu-load.js` with `tools/shot.mjs --init`.

## What the page did at 2 %

The bar shows 2 % from the request for the GPU until the browser draws the next frame of the page. In the original loading path, everything from the benchmark to the end of the `View` constructor ran in one go: the world, the sand maps, the foam, the sky, the far map. Every compute kernel and render pipeline was created with the synchronous `createComputePipeline` / `createRenderPipeline`, and three.js created its material pipelines synchronously in the first `render()`.

Measured on the RTX 5090 (Ryzen desktop), lagoon, quality medium (`tools/gpu-load.js`):

- 164 pipelines from 66 shader modules, 5.2 MB of WGSL. Built again one by one, they took 11.7 s of compiler time; the slowest single one (a three.js material of the water) 1.4 s.
- The GPU process was busy for 2.8 s in one stretch at the 2 % mark (sand reset and sand maps, mostly compiling) and for 5.7 s at the first frame (three.js materials).
- The sand maps were baked in one submission of 1300+ dispatches. The relaxation alone took 80 ms of GPU time on the 5090, a laptop GPU with a tenth to a twentieth of its throughput needs one to two seconds for it.
- GPU memory: 1.1 to 1.8 GB depending on scene and quality. The GPU process of the headless Chrome peaked at 1.9 GB private memory.

## Why that can end the whole browser

- Chrome and Edge run WebGPU in the GPU process, through Dawn. A synchronous pipeline creation is compiled there on the main thread when the command arrives (the WGSL is translated to HLSL, compiled to DXIL, and the driver compiles that once more). While it compiles, nothing else runs on that thread. MDN: the asynchronous variants are preferable "as it prevents blocking of GPU operation execution on pipeline compilation".
- The same process draws the browser itself. The `edge://gpu` page of the laptop shows `Skia Backend: GraphiteDawnD3D11`: Edge's own compositing runs on Dawn in that process. A page that keeps that thread busy for seconds freezes every tab, which is what the 2 % that stood still was.
- The GPU process has a watchdog: it is ended "if the driver takes too long to complete an operation (10 seconds or so)" (Brandon Jones, WebGPU device loss best practices). Seconds on a fast desktop CPU are easily ten on a laptop CPU with an old driver compiler.
- After a GPU process crash, a page gets a new adapter once; after the second crash within two minutes not again, after three within two minutes no page gets one, and after a platform-specific number of crashes only a browser restart helps (same source).
- For the laptop's driver Edge applies the workaround `exit_on_context_lost` ("Some drivers are unable to reset the D3D device in the GPU process sandbox"): when the D3D device is lost, for a driver reset (TDR) or a watchdog, the GPU process exits instead of recovering. With the browser's compositor in that process, that is the whole window.

The exact last step on the laptop was not observed. The load had two things that are known to end in exactly this chain on slow hardware: many seconds of compiling on the GPU process's main thread, and submissions long enough for a driver timeout. Both are gone now, and a crash that still happens is caught on the next visit.

## What engines do

- three.js: `renderer.compileAsync(scene, camera)` compiles every material with `createRenderPipelineAsync` before the first frame, "to avoid shader compilation stutter".
- Chrome's WebGPU documentation and samples create pipelines with `createComputePipelineAsync` / `createRenderPipelineAsync`. Dawn compiles those on worker threads where the embedder gives it some, as Chrome does: the compiles then run side by side and the GPU process's main thread stays free. Unreal and Unity precompile pipeline states asynchronously behind loading screens for the same reason (PSO precaching, shader warm-up).
- The device loss guide: listen to `device.lost`, keep single submissions short, and after a loss tell the user what happened.
- Firefox's driver crash guards, and the safe mode of game engines after a crash at start-up, remember that a start did not finish and choose the careful path next time instead of crashing again.

## What Swash does

1. **Every compute kernel compiles asynchronously** (`Kernel`, `createComputePipelineAsync`). Bind groups of the default layout need the compiled pipeline, so `Kernel.group()` returns a `KernelGroup` that becomes a `GPUBindGroup` at its first dispatch. A kernel dispatched before it is ready falls back to the synchronous path (same result, counted by `syncCompiles()`): the load awaits `compiled(device)` before anything is dispatched, so on the 5090 no kernel is compiled synchronously any more.
2. **The heavy render pipelines of Swash itself** (spray, underwater particles) go through `renderPipeline()`, the same idea for render pipelines. Fourteen small ones (22 in the lagoon) remain synchronous, together about 0.2 s of compiling, the largest 25 ms.
3. **three.js materials** compile with `compileAsync` before the first frame (`View.compile`), including objects outside the first view and the plants' levels of detail that are hidden until they have something to draw, so turning around later compiles nothing either.
4. **Start-up work waits and comes in pieces.** Constructors hand their bakes (sand reset, sand maps, foam, far map, spray veil) to `startup()`. While `App.create` holds the device (`holdStartup`), they wait until the pipelines are compiled and then run one by one, each awaited with `onSubmittedWorkDone`; the sand ripple relaxation is split into pieces of 260 steps. The longest single submission while loading is now 60 ms on the 5090 (was 2.7 s including compiling). Outside a load (the labs) they run at once, in the same order. Any kernel dispatched while work waits runs that work first, so the order on the queue stays the same: pictures of beach and lagoon are identical to the pixel before and after.
5. **A lost device ends the load** with the explanation of the device-lost screen (with "Load with low quality"), instead of building on a dead device.
6. **The guard.** A load marks itself in `localStorage` and clears the mark when the scene runs, on an error with the page still alive, or when the visitor leaves (pagehide). A mark left behind means the browser or the driver went down. The next visit then shows "The graphics crashed during the last load", advises updating the graphics driver, and waits for a click: "Load with low quality" or "Load as last time". The browser is never taken down twice in a row without the visitor asking for it.
7. **Only the features Swash uses** are requested, no longer every one the adapter has (shader-f16, subgroups and others were enabled before and used by nothing).
8. **The warm-up behind the loading screen** stops after 6 s on a slow card instead of simulating all 24 s; the 5090 needs about one second, so the first picture there is unchanged.

## What appears later

The first appearance of the bucket or a ball in a session caused a hitch. Measured on the RTX 5090 with `tools/gpu-load.js`, a first-use log of `setPipeline` and the longest submit around each spawn (baseline 6 to 7 ms):

| first time in a session | beach before | lagoon before | beach after | lagoon after |
|---|---|---|---|---|
| bucket in the hands | 175 ms | 471 ms | 7.6 ms | 10.1 ms |
| bucket set down | 13.9 ms | 9.9 ms | 7.5 ms | 6.2 ms |
| ball of sand (first edit of the sand) | 30 ms | 27 ms | 7.3 ms | 6.3 ms |
| beach ball | 7.4 ms | 6.7 ms | 6.2 ms | 6.2 ms |

- **The bucket** (`render/Pail.ts`) was made in `App.drive()`, after `View.compile()`: its material compiled synchronously in the frame that first showed it, and its shadow pipeline synchronously when the controls started. It is now made in `App.create` with the beach ball and the balls of sand, its shadow through `renderPipeline()`. Its print in the body pool (`Physics.pailShape`) is made with the world, rather than uploading the whole pool again when it is first set down.
- **The first edit of the sand** dispatches `sand.touch` for the first time, which costs the GPU about 12 ms once, wherever the edit is (a second edit elsewhere costs nothing extra; other kernels used first at a spawn, such as `spray.emit`, cost nothing measurable). The load now runs one edit outside the domain before the warm-up, so the kernel has run once behind the loading screen.
- **After the load** (`reportLateCompiles` in `gpu/kernel.ts`), every pipeline still created synchronously is named in the console. What can appear later is made while loading, as engines precache their pipeline states: the warning finds what was missed.

The beach ball had no hitch of its own: its look is made while loading. The late bucket also lacked `Body.wet` in its instances, so the picture stopped with an error every frame while the bucket was shown; making it in `App.create` fixed that as well.

## Time to the first picture

RTX 5090, headless Chrome on the dev server, time from navigation to `window.__ready`, automatic quality (`tools/gpu-load.js`, `readyMs`):

| | before | after |
|---|---|---|
| Beach (ultra) | 11.4 / 12.0 s | 7.2 / 7.8 s |
| Lagoon (ultra) | 16.7 s | 10.1 s |
| Lagoon (high) | 14.2 s | 7.3 s |
| Beach (high) | | 5.6 s |

Compiling side by side on worker threads, instead of one pipeline after another on one thread, is most of the gain.

## Measuring

    node tools/shot.mjs --url "/?scene=lagoon" --size 1280x720 --init tools/gpu-load.js --eval "gpuLoad.report()"

`report()` gives the time to `__ready`, the pipelines created synchronously and asynchronously, GPU memory, and the longest submissions with the code that made them. `gpuLoad.compileTimes(device, top, only)` builds every recorded pipeline again from fresh shader text and times it. Run it with `SWASH_SLOTS=1`, one GPU run at a time.

## Sources

- MDN, GPUDevice.createComputePipelineAsync(): https://developer.mozilla.org/docs/Web/API/GPUDevice/createComputePipelineAsync
- Chrome, WebGPU troubleshooting tips and fixes (adapter choice on laptops, crash limits): https://developer.chrome.com/docs/web-platform/webgpu/troubleshooting-tips
- Brandon Jones, WebGPU device loss best practices (watchdog, crash limits, recovery): https://toji.dev/webgpu-best-practices/device-loss
- three.js, Renderer.compileAsync (node_modules/three/src/renderers/common/Renderer.js)
- `edge://gpu` of the laptop: GPU0 NVIDIA Quadro T1000 *ACTIVE*, driver 27.21.14.6172 (461.72), D3D12 backend, Skia Graphite on Dawn D3D11, workaround exit_on_context_lost.
