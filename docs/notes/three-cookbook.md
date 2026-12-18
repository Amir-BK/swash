# three.js r187 WebGPU cookbook

Everything here was executed on three 0.187.0, Chrome, RTX 5090. Numbers in brackets such as (4.2) name the probe that proves the claim:

```
node tools/shot.mjs --url "lab/three/probes/"            # all claims, one line each
node tools/shot.mjs --url "lab/three/probes/?only=2,4.3" # chapters or single probes
node tools/shot.mjs --url "lab/three/?stats" --out shots/three/lab.png   # all recipes in one frame graph
```

Sample code: `lab/three/main.ts` is the frame graph, `bridge.ts` the glue between WGSL and materials, the other modules are one recipe each. "(source)" marks the few statements that come from reading `node_modules/three/src` only. GPU times were taken on an otherwise idle GPU; with Blender or another capture running they are several times higher.

## Short version

1. `new WebGPURenderer({ device, canvas, reversedDepthBuffer: true, antialias: false, alpha: false })`, `await init()`. One `render()` is exactly one `queue.submit`, so raw work and three passes run in the order of the JavaScript calls.
2. Write big shading functions in WGSL that take **only the varyings as parameters** and read frame data, textures and samplers as **named globals** (section 3). No parameter lists with 30 entries, no duplicate samplers.
3. `wrapTexture` in `src/gpu/textures.ts` covers every format, mips, arrays and raw depth reads. Only hardware-filtered depth comparison needs three more properties (section 2).
4. Ping-pong: two wrappers, assign `node.value`. Never touch `sourceTexture`.
5. Refraction: snapshot the opaque picture with one quad (0.04 ms at 1440p), then draw water **into the same target**. No depth copy.
6. Take the hand-written TAA (`lab/three/taa.wgsl`, 0.10 ms at 1440p). TRAANode is as good at rest and in slow motion, 2 dB worse in fast motion, flickers twice as much and costs 2.4 times as much; TAAUNode is blurry.
7. Put `optimizeDeps: { exclude: ['three'] }` into `vite.config.ts`. three ships bundled ES modules, so nothing is lost, pages start faster (1.8 s instead of 5.3 s for a probe page), and the add-ons can no longer end up with a second copy of three.js (see the traps).

## 1 Renderer on our device

```ts
const renderer = new WebGPURenderer({ device, canvas, reversedDepthBuffer: true, antialias: false, alpha: false, trackTimestamp: true });
await renderer.init();                                 // render() before this throws (1.5)
renderer.setPixelRatio(1);                             // all sizes in device pixels
renderer.setSize(width, height, false);
renderer.toneMapping = NoToneMapping;
renderer.outputColorSpace = LinearSRGBColorSpace;      // the last pass encodes sRGB itself, section 9
```

- **Float targets stay raw.** Tone mapping and colour conversion only happen when the target is `null`, whatever `toneMapping` says. `fragmentNode` writes 8.5, -2 and 0.001 unchanged (1.1). `colorNode` does not: on opaque materials it clamps to >= 0 and forces alpha to 1. Use `fragmentNode` everywhere.
- **Order is call order** (1.2). `render()` creates its encoder, records and submits before it returns. A raw command buffer takes effect where *you* submit it, not where you recorded it.
- `queue.writeBuffer` takes effect before the *next* submit. Writing the same uniform buffer twice in one command buffer gives both passes the last value; three avoids that because every render() is a submit of its own.
- three configures the canvas context itself, `alphaMode` from `alpha` (source). An app that owns the canvas can give the renderer `new OffscreenCanvas(1, 1)`. But BloomNode, TRAANode, TAAUNode, PassNode and RTTNode size themselves from `getDrawingBufferSize()`: bloom then works at 0 x 0 without any error (9.3). Call `renderer.setSize(w, h, false)` if one of them is used.
- `init()` overwrites `device.onuncapturederror` (1.5); `addEventListener('uncapturederror', ...)` keeps working.

**The camera.** On the first render() with a camera three sets `camera.coordinateSystem` and `camera._reversedDepth` and recomputes the projection, which throws away manual edits (1.3). Set them yourself right after creation, then the matrix is yours:

```ts
camera.coordinateSystem = renderer.coordinateSystem;
camera._reversedDepth = renderer.reversedDepthBuffer;
camera.updateProjectionMatrix();
// distance along the view axis from a stored depth value, any projection of PerspectiveCamera, reversed depth:
// distance = m[14] / (depth + m[10])   with m = camera.projectionMatrix.elements
```

`setViewOffset()` also sets `camera.aspect = fullWidth / fullHeight`. Pass the size of the final picture, not a scaled and rounded scene size: 1281 x 720 for a 1920 x 1080 picture stretches it by up to 0.7 px. Harmless alone, but everything rendered or computed with the other aspect no longer lines up.

**Reversed depth.** Clear value 0, near = 1. Write `depthFunc` and `polygonOffset` as for standard depth, three mirrors both (1.4). Give every own `DepthTexture` the type `FloatType`: the default is depth24plus, which throws the precision away again (1.5).

## 2 Raw GPUTextures in materials

`wrapTexture(gpuTexture, { filter, wrap, anisotropy })` is all it takes. What it sets, and why:

| property | reason |
|---|---|
| `format`, `type` (Red/RG/RGBAFormat with FloatType or HalfFloatType) | r32float to rgba32float and r16float to rgba16float filter linearly; the 32 bit ones need the device feature float32-filterable (2.1) |
| `isArrayTexture` for more than one layer | ExternalTexture never looks at the GPUTexture. Without the flag: "expected 'texture_2d_array<f32>', got 'texture_2d<f32>'" (2.3) |
| `isDepthTexture` for depth formats | `textureLoad` on `texture_depth_2d` or `texture_depth_2d_array`, no sampler (2.7) |
| `minFilter = LinearMipmapLinearFilter` if there are mips, `generateMipmaps = false` | trilinear `.level(1.5)`; three must not touch our mips (2.2) |

`texture()`, `textureLoad()`, `.level()` and `.depth(layer)` work in vertex and fragment stage. `texture()` of a one-channel format has the TSL type `float`, so it splats when written to a vec4.

Hardware-filtered depth comparison on a raw depth texture (2.7, 3.7):

```ts
const shadow = Object.assign(wrapTexture(rawDepth), { compareFunction: GreaterEqualCompare, magFilter: LinearFilter, minFilter: LinearFilter });
```

**Ping-pong** (2.4): one wrapper per side, one node, swap the node's value. 100 swaps create no pipeline, module or bind group.

```ts
const sides = [wrapTexture(pair.a), wrapTexture(pair.b)];
const height = named('height', sides[0]);              // a uniformTexture node, section 3
height.value = pair.read === pair.a ? sides[0] : sides[1];   // every frame before render()
```

Assigning `texture.sourceTexture` is ignored, and with `needsUpdate = true` it throws "Texture already initialized" (2.5). To replace a texture for good (new resolution): wrap the new one, assign it to `node.value`, `dispose()` the old wrapper, `destroy()` the old GPUTexture (11.5).

**Samplers are scarce**: 16 per stage, and every texture with a linear filter takes one. Wrap one texture linear and all others with `filter: 'nearest'`; those get no sampler slot and can still be filtered through the first one's sampler: `textureSampleLevel(foam, height_sampler, uv, 0.0)` (2.8).

**The other direction**: the GPUTexture of anything three renders is `renderer.backend.get(texture).texture`, usage 23 (copy, binding, attachment). It exists after `renderer.initRenderTarget(rt)` or the first render() and is another one after `rt.setSize()` (11.2).

## 3 WGSL inside materials: the one pattern

`wgslFn(code, includes)` emits every node in `includes` before the function. That includes uniform buffers and textures with a fixed name, so a shading function can read them as globals:

```ts
// bridge.ts, shortened
export function library(code: string): Node { /* wgsl(code), cached by text so that it is emitted once */ }
export function shader(code: string, uses: (Node | Node[])[] = []) { return wgslFn(code, uses.flat()); }
export function block(name: string, data: UniformStruct): Node[] {
  const node = new BufferNode(cpuCopyOf(data), data.name, 1);        // the Float32Array inside UniformStruct
  return [library(data.wgsl), node.setName(name).setGroup(renderGroup)];
}
export function named(name: string, texture: Texture) { return uniformTexture(texture).setName(name); }
export function namedShadow(name: string, depth: Texture) { const n = named(name, depth); return [n, samplerComparison(n)]; }
export const result = (name: string, members: Record<string, string>) => struct(members, name);
```

```ts
const F = block('F', frameStruct);                     // -> F.value[0].time
const height = named('height', sides[0]);              // -> height, height_sampler
const shadow = namedShadow('sunShadow', depthArray);   // -> sunShadow, sunShadow_sampler (comparison)
const Surface = result('Surface', { colour: 'vec4', motion: 'vec2' });

const shade = shader(/* wgsl */`
fn sand_surface(world: vec3f, now: vec3f, before: vec3f, px: vec4f) -> Surface {
  let f = F.value[0];
  let h = textureSampleLevel(height, height_sampler, world.xz / 72.0 + 0.5, 0.0).x;
  var o: Surface;
  o.colour = vec4f(sand_albedo(h) * f.sunColour * sand_lit(world), 1.0);
  o.motion = now.xy / now.z - before.xy / before.z;
  return o;
}
fn sand_albedo(h: f32) -> vec3f { ... }                // helpers and consts may follow the entry function
`, [Surface, F, height, shadow, library(sandLibrary)]);

const out = shade({ world: v.world, now: v.now, before: v.before, px: fragCoord }).toVar();   // toVar: evaluated once
material.fragmentNode = outputStruct(out.get('colour'), out.get('motion'));
```

Why this one: the signature stays short, the same node objects serve all materials, ping-pong swaps happen in one place, and the WGSL can be pasted into a raw pipeline that declares the same globals. Facts behind it:

- The buffer is read from the CPU array and uploaded at every render(), see 3.3 for the count. `flush()` of the raw buffer is only needed when compute binds the same struct. `UniformStruct` keeps its array private at the moment; a `readonly data` would save the cast in `bridge.ts`.
- Raw `GPUBuffer` instead of a second upload: `renderer.backend.get(new StorageBufferAttribute(array, 1)).buffer = raw` before first use, then `storage(attribute, 'Struct', 1).toReadOnly().setName('R')`, read `R.value[0]`. Needs STORAGE usage (3.4).
- Passing textures and samplers as parameters works as well: `fn f(t: texture_2d<f32>, a: texture_2d_array<f32>, d: texture_depth_2d, s: sampler, c: sampler_comparison, x: f32)` with `sampler(node)` and `samplerComparison(node)` (3.1, 3.6).
- A `uniformArray` passed by value through nested functions costs nothing measurable: 48 vec4 and 48 nested calls per pixel take the same time as a named block (3.8). So `src/render/wgsl.ts` is fine as it is. The element stride is 16 bytes; read floats by name as `.value[i].x` (3.5).
- Several results: a `struct()` as above, or a `mat4x4f` whose columns you take with `.element(i)`. Without `.toVar()` the function runs once per member (3.2).
- Reading `@builtin(position)`: the tiny `FragCoordNode` in `bridge.ts`. `screenCoordinate` gives xy only.
- `renderer.debug.getShaderAsync(scene, camera, mesh)` returns the final WGSL of both stages.

Rules of the parser: the code must start with `fn` (comments before it are fine), and the parameter list ends at the first `)` (source). Names of textures, blocks, attributes and varyings are emitted as they are. Not usable (3.9): `object`, `render` and `output`, which three declares itself, and the reserved WGSL words that come to mind first: `filter`, `pass`, `patch`, `target`, `set`, `get`, `ref`, `type`, `shared`, `common`, `resource`, `smooth`, `layout`, `active`, `move`, `mod`.

**Vertex stage with own varyings** (5.1, `surface.ts`):

```ts
const v = { world: varyingProperty('vec3', 'v_world') };
material.vertexNode = Fn(() => {
  const o = vertex({ grid: attribute('position', 'vec3').xz, rect: attribute('aPatch', 'vec4') }).toVar();
  v.world.assign(o.get('world'));
  return o.get('clip');
})();
```

`varying(out.get('world'))` looks shorter but throws "Cannot read properties of null (reading 'getMemberType')".

## 4 Frame graph: opaque, snapshot, water

```ts
const scene = new RenderTarget(w, h, { count: 2, type: HalfFloatType, format: RGBAFormat, minFilter: NearestFilter, magFilter: NearestFilter,
  depthTexture: new DepthTexture(w, h, FloatType) });
scene.textures[1].format = RGFormat;                   // motion, rg16float

renderer.setRenderTarget(scene);
renderer.render(opaqueScene, camera);                  // clears colour, motion and depth

renderer.setRenderTarget(snapshot);
snapshotQuad.render(renderer);                         // rgba16float colour + r32float distance, both linear filtered

renderer.setRenderTarget(scene);                       // same target again
renderer.autoClear = false;
renderer.render(waterScene, camera);                   // depth test against the real depth, reads only the snapshot
renderer.autoClear = true;
```

Water reads the snapshot, never the target it draws into. A depth texture cannot be sampled while it is attached, and three has no read-only depth attachment.

Cost at 2560 x 1440, best of three runs (4.2; an empty render() is 0.027 ms, most of it the submit):

| way to seed the second picture | ms |
|---|---|
| quad: colour + r32float distance, then draw into the same target | **0.038** |
| `copyTextureToTexture` colour | 0.037 |
| `copyTextureToTexture` depth | 0.039 |
| raw encoder, colour + depth in one submit | 0.035 |
| quad: colour + motion + `depthNode` | 0.051 |

The copies are equally cheap, but a separate water target needs colour, motion and depth, and fragments behind copied depth are rejected a little slower (0.043 against 0.034 ms for a fully hidden heavy layer, 0.83 ms if visible). The snapshot also hands the shader a filterable, linear distance.

- **First render() into a target with `autoClear = false` clears its depth once** (4.1). If you seed depth by copy, call `renderer.setRenderTarget(rt); renderer.clear()` first, and again after every resize.
- **Transparent materials blend every attachment**, motion included, each with its own alpha (4.4). To blend only the colour, set a rule for the pass: `const rule = mrt({ colour: vec4(0), motion: vec4(0) }); rule.setBlendMode('colour', new BlendMode(MaterialBlending)); renderer.setMRT(rule)`. It matches the `name` of the target textures and also works with `fragmentNode`; the node values in it are ignored then.
- **Pipelines are shared by shader code and state, and only the format of attachment 0 is part of the key** (4.3). The same WGSL in a target with another attachment count or another second format reuses the wrong pipeline: "Attachment state ... is not compatible". A second material with the same code fails too. Remedy: make the code differ, or set an unused state that is in the key (`material.stencilFuncMask = 1`).
- `renderer.readRenderTargetPixelsAsync(rt, x, y, w, h, textureIndex, layer)` returns tightly packed rows, row 0 at the top, `Uint16Array` half floats for half float targets.

## 5 CDLOD patches

```ts
const geometry = new InstancedBufferGeometry();
geometry.setIndex(...); geometry.setAttribute('position', gridVertices);
const patches = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);   // leave usage alone
geometry.setAttribute('aPatch', patches);
mesh.frustumCulled = false;

// per frame
patches.array.set(...); geometry.instanceCount = count;
patches.clearUpdateRanges(); patches.addUpdateRange(0, count * 4); patches.needsUpdate = true;
```

- Changing the count creates nothing: no pipeline, buffer or bind group in 20 frames. `instanceCount = 0` draws nothing (5.1).
- Do **not** set `DynamicDrawUsage`. It uploads the whole array in every render() that uses the geometry: 5 passes, 5 uploads. With `needsUpdate` it is 1.
- Build the clip position from `cameraProjectionMatrix.mul(cameraViewMatrix)` and the same mesh works in shadow passes.
- Patches chosen on the GPU (5.2): put raw buffers behind three's attributes before the first render(), `backend.get(storageAttribute).buffer = instances` and `backend.get(indirectAttribute).buffer = args`, geometry without attributes, `setDrawRange(0, 6)`, `setIndirect(indirectAttribute)`.

## 6 Height map of bodies from above

One pass, no depth, both edges at once: store (top, -bottom) and blend with MAX.

```ts
const edges = new RenderTarget(n, n, { type: FloatType, format: RGFormat, depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter });
m.fragmentNode = vec4(positionWorld.y, positionWorld.y.negate(), 0, 1);
m.side = DoubleSide; m.depthTest = m.depthWrite = false;
m.blending = CustomBlending; m.blendEquation = MaxEquation; m.blendSrc = m.blendDst = OneFactor;

const camera = new OrthographicCamera(-36, 36, 36, -36, 0, 30);   // row 0 is z = -36, matches uv = xz / 72 + 0.5
camera.position.set(0, 20, 0); camera.up.set(0, 0, -1); camera.lookAt(0, -10, 0);
camera.layers.set(LAYER.edges);                        // picks the meshes
renderer.setClearColor(new Color(-1000, -1000, 0), 1);
scene.overrideMaterial = m; renderer.setRenderTarget(edges); renderer.render(scene, camera); scene.overrideMaterial = null;
```

Correct for rg32float and rg16float, reversed and standard depth (6.1); no depth buffer means the depth convention never matters. Blending rg32float needs the device feature `float32-blendable`; where it is missing take rg16float (4 mm steps at 4 m height, 1 mm below 2 m). Compute reads the result through `renderer.backend.get(edges.texture).texture`. Materials with their own `vertexNode` are *not* handled by `overrideMaterial`, see 7.

## 7 Shadow cascades by hand

```ts
const depth = new DepthTexture(4096, 4096, FloatType, undefined, undefined, undefined, LinearFilter, LinearFilter, undefined, undefined, 2);
depth.compareFunction = GreaterEqualCompare;           // LessEqualCompare without reversed depth
const shadow = new RenderTarget(4096, 4096, { count: 0, depth: 2, depthTexture: depth });   // no colour attachment

for (const layer of [0, 1]) { renderer.setRenderTarget(shadow, layer); renderer.render(scene, cascadeCamera[layer]); }   // 1 submit each
```

In WGSL, with `namedShadow('sunShadow', depth)`:

```wgsl
let d   = textureLoad(sunShadow, vec2i(uv * 4096.0), layer, 0);                              // raw, for the blocker search
let lit = textureSampleCompareLevel(sunShadow, sunShadow_sampler, uv, layer, receiverDepth); // 2 x 2 hardware PCF, 1 = lit
// uv = clip.xy * vec2f(0.5, -0.5) + 0.5, clip = shadowViewProj * world; reversed depth: push the receiver towards 1
```

- `textureGather` on depth works too but wants a *non-filtering* sampler. Donor: any 1 x 1 `DepthTexture` without `compareFunction` but with LinearFilter, named in the includes (7.1).
- Depth-only material: `fragmentNode = vec4(0)`; three has no pipelines without a fragment stage (source).
- `overrideMaterial` takes `positionNode` from the mesh's own material, but not `vertexNode` (6.2). Displaced meshes therefore get a twin with a depth-only material and `material.allowOverride = false`, on the layer that the cascade cameras see.
- Resizing (7.2): a depth-only target takes its size from the depth texture, `setSize()` alone changes nothing. `Object.assign(depth.image, { width: n, height: n }); rt.setSize(n, n, 2)`. Array targets with colour drop to one layer if the third argument is missing.
- The maps must not be bound by anything that renders into them, so keep them out of the `uses` of casters.

## 8 Temporal anti-aliasing

Measured on the beach of `lab/three`, 1920 x 1080, against the same moment supersampled 256 times, mean of two runs that differ by up to 0.6 dB. PSNR in dB after tone mapping, higher is better; "sharp" is the gradient energy relative to the truth; "flicker" the mean change of a resting picture per frame in 8 bit steps. Reproduce with `--url "lab/three/?still&aa=taa" --eval "await lab.evaluate()"`.

| resolver | at rest | 0.7 px/frame | 8 px/frame | sharp, rest / slow / fast | flicker | GPU at 1440p |
|---|---|---|---|---|---|---|
| none | 44.4 | 44.4 | 44.4 | 1.41 / 1.41 / 1.41 | shimmers in motion | 0 |
| **`taa.wgsl`** | **51.9** | 41.7 | **43.7** | 0.85 / 0.67 / 0.68 | **0.04** | **0.10 ms** |
| TRAANode | 51.0 | 41.6 | 41.5 | 0.87 / 0.59 / 0.54 | 0.09 | 0.24 ms |
| TAAUNode, scale 1 | 45.5 | 36.1 | 36.3 | 0.66 / 0.28 / 0.27 | 0.01 | 0.19 ms |
| **`taa.wgsl`, scale 2/3** | **44.6** | **38.7** | **39.4** | 0.67 / 0.48 / 0.48 | 0.05 | 0.08 ms |
| TAAUNode, scale 2/3 | 40.1 | 34.6 | 34.7 | 0.43 / 0.21 / 0.20 | 0.03 | 0.17 to 0.22 ms |
| `taa.wgsl`, scale 1/2 | 41.3 | 36.9 | 36.9 | 0.54 / 0.35 / 0.35 | 0.07 | |

Without anti-aliasing the moving picture scores well because a single frame does not show crawling edges; the row tells how much detail every resolver costs.

**Recipe** (`frame.ts`, `taa.ts`, `taa.wgsl`)

1. Jitter: Halton (2, 3), 16 phases; 32 made no difference, not even at half resolution. `camera.clearViewOffset()`, build the unjittered `viewProj`, then `camera.setViewOffset(outW, outH, jx * outW / w, jy * outH / h, outW, outH)` and build the jittered one. A positive offset moves the sample right and down, so texel `i` was sampled at `i + 0.5 + jitter`.
2. Motion in the second attachment: `clip now / w - clip before / w` with **unjittered** matrices, y up, divided in the fragment shader. This is also three's convention. Displaced geometry evaluates the same vertex with last frame's textures; rigid bodies use `uniform(new Matrix4()).onObjectUpdate(({ object }) => object.userData.previousWorld ?? object.matrixWorld)`.
3. Resolve: 3 x 3 current samples weighted by `exp(-3.5 d^2)` from the pixel centre, motion of the closest depth in the 3 x 3 block, history with Catmull-Rom in 5 taps, clipped towards the mean in YCoCg, then a weighted mean with the sample weight kept in alpha.
4. Two targets swap roles: `history.value = before.texture; renderer.setRenderTarget(now); quad.render(renderer)`.

What moved the numbers:

- **Filter falloff 3.5.** With 1.9 the resting picture drops by 4.3 dB and from 0.85 to 0.67 in sharpness; in motion nothing changes.
- **Short memory as soon as anything moves.** 24 frames at rest, 5 from half a pixel per frame on, because every moving frame resamples the history once more. Keeping 22 frames costs 1 dB in slow and 3.7 dB in fast motion, where sharpness falls from 0.68 to 0.51.
- **Detail boost when upscaling.** Multiply screen derivatives in procedural shading and LOD by `inputWidth / outputWidth`, otherwise the detail is filtered away before the resolve can rebuild it. Doing that for the sand alone brings 5 dB at rest and 2 dB in motion at scale 2/3.
- **`before` must mean one rendered frame ago.** If the simulation pauses, or runs 0 or 2 steps in a frame, the other side of a ping-pong pair is the wrong past and the motion vectors lie: 5 dB at rest. See `NamedPair.follow(stepped)`.
- Memory at rest is a matter of taste: 8 frames instead of 24 score 2 dB better but flicker almost twice as much.
- Compressing the luma, `c / (1 + k luma)`, does not show in these numbers for k from 0.2 to 1. It calms glints but darkens hard edges: a pixel half covered by white next to black ends at 0.45 for k = 0.2 and at 0.33 for k = 1.
- Nine history taps instead of five changed nothing.

**three's nodes in a hand-made graph** (`temporal.ts`). They want to live in RenderPipeline. Outside:

```ts
const beauty = Object.assign(texture(scene.textures[0]), { passNode: { renderTarget: scene } });   // they read the size from it
const node = traa(beauty, texture(scene.depthTexture), texture(scene.textures[1]), camera);
trigger.material.fragmentNode = node;  trigger.render(renderer);   // any first use builds it
node.updateBefore({ renderer });                                   // afterwards once per frame, after the scene pass
result = node.getTextureNode().value;                              // rgba16float
```

- `traa(passTexture(...))` instead compiles, runs and does **nothing**: `PassTextureNode.clone()` drops the offset of neighbour lookups and the history is clipped to the current pixel (8.1). The same happens with `someEffect.getTextureNode()` as input. `traa(rtt(effect), ...)` repairs it at the price of a copy.
- The jitter callbacks only exist inside RenderPipeline. Outside, keep your own jitter; TAAUNode also needs `node._jitterOffset.value.set(jx, jy)`.
- TAAUNode computes a lock for thin features but never stores it, its resolve target has one attachment (8.1).
- TRAANode rejects history by a fixed difference in standard depth, 0.0005 (source). With near = 0.05 that is 0.25 m at 5 m distance and 4 m at 20 m.

**With RenderPipeline and `pass()`** (8.2, 8.3): `scenePass.setMRT(mrt({ output, velocity }))`, then `traa(scenePass.getTextureNode('output'), scenePass.getTextureNode('depth'), scenePass.getTextureNode('velocity'), camera)`; jitter and history are automatic, reversed depth works. Ask for `getTextureNode('velocity')` or `getTexture('velocity')` before the first render, that call creates the attachment. `velocity` is wrong for displaced vertices: it compares the displaced position with the raw attribute. Override it per material with `material.mrtNode = mrt({ velocity: ownMotion })`.

## 9 Post chain

**Straight to the canvas** (9.1): with `outputColorSpace = LinearSRGBColorSpace` and `NoToneMapping` the last quad writes into the canvas in one submit, and the shader does tone curve and sRGB itself. With the default colour space three renders into an internal rgba16float buffer and adds a conversion quad: 2 submits.

```ts
const m = new NodeMaterial();
m.fragmentNode = shader(finalWgsl, [resolved])({ px: fragCoord, bloom: bloom(resolved, 0.1, 0.6, 1.6).rgb });
m.depthTest = m.depthWrite = false;
const quad = new QuadMesh(m);                          // create once
renderer.setRenderTarget(null); quad.render(renderer);
```

- `bloom(texture(rt.texture), strength, radius, threshold)` works on any texture: 12 submits, 5 levels, half of the drawing buffer size (9.2).
- Effect nodes (bloom, traa, rtt, pass) render themselves *before* the material that uses them, at most **once per animation frame**. Rendering several frames in one callback reuses the old result; `renderer._nodes.nodeFrame.update()` in between starts a new one (9.2).
- `RenderPipeline(renderer, outputNode).render()` replaces PostProcessing, adds tone mapping and sRGB by itself, 1 submit.

## 10 GPU timestamps

`trackTimestamp: true`; `await renderer.resolveTimestampsAsync('render')` returns the sum of the latest frame in milliseconds and fills `renderer.backend.timestampQueryPool.render.timestamps`, one entry per pass. `lab/three/timing.ts` turns that into labels:

```ts
renderer.render(scene, camera);  times.label('opaque');     // everything recorded since the last label
times.collect();                                            // once per frame; also empties the pool of 2048 queries
```

Raw timestamp queries on the same device do not interfere (10.1). Reading back takes a few frames. Passes drawn meanwhile must be ticked off as well, otherwise the next label collects them all: that is why `label()` also runs while a read-back is pending. For copies, which have no pass, and for anything below 0.05 ms use `GpuSpan` in `probes/kit.ts`: it queues 6 ms of ballast first and compares 17 calls with one.

CPU cost once warm (10.2): `QuadMesh.render()` 10 us, a scene 10 us plus 0.8 us per mesh.

## 11 Compiling, updating, resizing, freeing

- **Compile hitches** (11.1). A heavy material blocks the GPU queue for 270 ms at its first render(); the call itself returns after 1 ms, so CPU timings do not show it. `renderer.setRenderTarget(target); await renderer.compileAsync(scene, camera)` takes as long but never stalls the queue for more than 0.5 ms. It compiles for the current render target, MRT and sample count; another target format compiles again.
- **Uniforms** never recompile. Replacing a node needs `material.needsUpdate = true` and compiles a new module and pipeline every time; without the flag the old graph stays silently active (11.4).
- **Resizing**: `rt.setSize()` is enough, materials that sample the target follow by themselves (11.2); depth-only targets are the exception, 7. Raw views and bind groups of its GPUTexture are stale afterwards.
- **Leaks**: a `QuadMesh` or `Mesh` created per frame leaves a render object behind each time (11.3). Keep them; `material.dispose()` frees what belongs to it.
- `scene.matrixWorldAutoUpdate = false` plus one `updateMatrixWorld()` saves the traversal in every further pass.

## Traps at a glance

| symptom | cause |
|---|---|
| "Multiple instances of Three.js", effects that worked yesterday fail validation by the hundreds | Vite bundles dependencies in advance, finds add-ons late that only a lab page imports, and bundles again while the page loads. `tools/shot.mjs` runs without HMR, so nothing reloads the page. `optimizeDeps: { exclude: ['three'] }`; until then `import './one-three.ts'` first. Not `optimizeDeps.entries` with all labs: one syntax error in any of them switches the scan off for everybody |
| "expected 'texture_2d_array<f32>', got 'texture_2d<f32>'" | `isArrayTexture` missing, 2 |
| anti-aliasing has no effect, no error | `traa(passTexture(...))`, 8 |
| bloom is missing, no error | drawing buffer of 1 x 1, 1 |
| copied depth vanishes in the first frame | one-time clear, 4 |
| "Attachment state ... is not compatible" | shared pipeline, 4 |
| motion vectors smear under transparent things | all attachments blend, 4 |
| bloom or TRAA lags when frames are stepped | once per animation frame, 9 |
| first frame uses another projection than the rest | camera flags, 1 |
| shadow map keeps its old size, or an array shrinks to one layer | `setSize()`, 7 |
| frame rate drops over minutes | objects created per frame, 11 |
| one pass suddenly takes 1 ms in the overlay | passes without a label, 10 |
| "Cannot read properties of null (reading 'getMemberType')" | `varying()` on a struct member, 3 |
| `'patch' is a reserved keyword` | name of an attribute, varying or texture, 3 |
