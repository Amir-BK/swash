# Sharpening after the temporal resolve

The setting Graphics > Sharpness (`sharpen`, 0 to 100 %, default 75 %) restores what the temporal resolve softens and, above that, makes the picture crisper. 0 % skips the pass. Photos are sharpened at the same strength as the live view they were framed in.

Code: `src/render/post/sharpen.wgsl` (the pass, with the reasons for its place in the header), `src/render/post/Post.ts` (dispatch, own texture), `src/app/settings.ts` and `src/app/App.ts` (setting).

## Why the picture needs it

The temporal resolve (Karis 2014) blends each frame into a history. Three things in it soften the picture: the reconstruction filter that spreads a jittered sample over a few pixels, the bilinear or bicubic resampling of the history along the motion, which adds a little blur every frame, and the upscaling from the internal resolution once the resolution setting or the adaptive resolution lowers it (down to 75 %). Sand grain, rock texture and the edges of foam lose crispness first.

## What CAS does

AMD's FidelityFX Contrast Adaptive Sharpening (Lottes 2019) reads a pixel and its cross of four neighbours, finds the local minimum m and maximum M, and gives the cross a negative weight scaled by an amplitude

    amp = sqrt(min(m, 1 - M) / M)
    w   = -amp / lerp(8, 5, sharpness)
    out = (e + w (b + d + f + h)) / (1 + 4 w)

The amplitude is large where the neighbourhood is mid-toned and of low contrast (sand, rock), small where it already spans a strong edge, and zero where it reaches black or the top of the range. Sharpening therefore goes where detail is faint and stays away from where it would clip or ring. Written as an unsharp mask, out = e + g (e - (b + d + f + h) / 4) with the gain g = 4W / (1 - 4W), W = amp / lerp(8, 5, sharpness): at full sharpness 4 at full amplitude and 0.67 at half. FSR 1's RCAS (robust CAS) solves per pixel for the largest negative lobe that keeps the result within range instead of trusting the amplitude alone.

## This version

Per pixel, on the 3 x 3 neighbourhood (`post_cas` in sharpen.wgsl), with s the setting:

1. Amplitude as in CAS, with soft extremes: m and M are the means of the extremes of the cross and of the whole 3 x 3, both with the centre, so a single dark or bright diagonal pixel does not shut it off.
2. An unsharp mask on the cross, not CAS's normalised lobe: the centre moves away from the mean of its four neighbours by the gain 2.5 x s x amp. Against CAS at full sharpness that is about twice the gain where the amplitude is middling (along edges: 1.25 against 0.67 at half amplitude, s = 1) and less where it is full (flat, low contrast areas: 2.5 against 4), so the clamp in 3. does more of the work than in CAS.
3. A clamp to the range of the 3 x 3, simpler than RCAS's solve. A pixel at the foot of an edge is level with some of its neighbours and gets no rim, so edges get no halo or ringing. By design a pixel that stands out from all eight neighbours (a grain, a speck; 2 to 3 % of the pixels) may stand out further, by s x POST_CAS_LEAD (1) times its distance to them, which keeps sand grain and specks crisp. Measured at 75 %: 0.08 to 0.27 % of the pixels outside the 3 x 3 range of the unsharpened picture by more than 2 levels, almost all of them such extrema (at most 0.006 % elsewhere); strict minima end up 5 to 10 levels (99th percentile, at most 19 to 47) below their darkest neighbour. POST_CAS_LEAD = 0 would hold every pixel within the range of its neighbourhood.

Only the luminance changes: the colour is scaled by the ratio of new to old luminance, so it keeps its chromaticity and no coloured fringes appear.

## Where it runs, and why there

    resolve (history) -> overlay -> meter, bloom -> sharpen -> final (bloom mix, lens, exposure, tone curve, dither)

- After the resolve, into a texture of its own: the history stays unsharpened. Sharpening inside the history would sharpen what was sharpened the frame before, frame after frame, and the picture would crawl. Checked: 16 frames at 0 after 128 frames at 100 % differ from 16 frames at 0 after a cut by 0.012 levels on average.
- After the meter and the bloom: they read the unsharpened picture, and the pass reads the exposure that the meter has just written for this frame, the one the final pass applies.
- On display-like values, not on light: a glint or the sun is a thousand times brighter than the water beside it, and a sharpening of linear HDR values rings around it. The pass squashes the exposed luminance x to sqrt(x / (1 + x)), 0..1, which follows the AgX curve of final.wgsl closely: x = 0.01, 0.18, 1, 4, 16 give 0.10, 0.39, 0.71, 0.89, 0.97 against AgX 0.06, 0.44, 0.75, 0.93, 1.00. Foam, glitter and glints are then sharpened by their local contrast like everything else, without rims: at 75 % foam has 1.54 to 1.68 times the mean |Laplacian| of the unsharpened picture and glitter 1.28, while the luma in a ring of 1 to 3 pixels around pixels of luma 235 and more changes by -0.5 to +1.6 levels on average, and 4x crops show no ring. Only what lies near the top of the range, the sun disc (1.00) and the cores of the brightest glints, has no amplitude left and keeps its values. The back conversion is written as 1 / (1 + x) - (t - e)(t + e), exact for an unchanged pixel even where 1 - t^2 would lose every digit.
- Before the final pass rather than inside it (where the earlier fixed sharpening was): 0 skips it entirely, and the profiler times it on its own as `sharpen`.

## Photos

A photo is sharpened like the live view, at the strength of the setting, on the mean of its sub-frames and before exposure, noise and the tone curve. Its sub-frames are drawn at full size without history, so there is less softness to restore than in the live view, but the setting is as much a look as a repair, and a picture should look like what was framed. 0 % leaves photos alone as well. At size 2 or 3 the pass works on finer pixels, so seen at the size of the screen it adds less.

Measured at 75 %, photo size 1 (1080 x 720, the same pixel scale as the 3:2 frame of the preview), the stone view, mean |Laplacian| over the 27 tiles of 120 x 120 with structure:

| | median ratio | quartiles |
|---|---|---|
| photo at 75 % / its preview at 75 % | 1.003 | 1.001 to 1.009 |
| photo at 0 / the preview at 75 % (the pass skipped for photos) | 0.62 | 0.58 to 0.65 |
| photo at 75 % / photo at 0 | 1.63 | 1.55 to 1.72 |
| photo at 0 / preview at 0 | 1.05 | 1.00 to 1.06 |

So a photo now keeps the sharpness of its preview within 1 %, where with the pass skipped it lost 38 % of it. Without any sharpening the supersampled photo is only 5 % sharper than the converged preview of a still view.

## Choosing the default

One capture run at 1280 x 720, quality high, three views (start view with rocks and foam; a close view of sand ripples and rock; against the sun over the glitter), each from a cut with 120 frames of the frozen world and 8 more frames read back; the sharpening is the only difference between the variants, because the history is the same. Measured: mean |Laplacian| of the luminance (sharpness), mean |difference| between consecutive frames (flicker from the jitter), and the share of pixels outside the 3 x 3 range of the unsharpened picture by more than 2/255 (overshoot). Ratios to the picture without sharpening, means over the tiles with structure:

| | earlier fixed (0.9 in final.wgsl) | 25 % | 50 % | 75 % | 100 % |
|---|---|---|---|---|---|
| Sharpness, start / sand / sun | 1.31 / 1.32 / 1.26 | 1.26 / 1.26 / 1.22 | 1.47 / 1.46 / 1.38 | 1.63 / 1.62 / 1.50 | 1.76 / 1.75 / 1.61 |
| Flicker, start / sand / sun | 1.44 / 1.43 / 1.37 | 1.37 / 1.34 / 1.31 | 1.63 / 1.61 / 1.54 | 1.84 / 1.82 / 1.72 | 2.00 / 1.97 / 1.87 |
| Overshoot, worst tile | 0 to 0.03 % | 0.04 to 0.08 % | 0.13 to 0.35 % | 0.29 to 0.70 % | 0.41 to 1.1 % |

Crops, mean |Laplacian| in 8 bit levels (off, before, 50, 75, 100 %): sand grain 5.4, 7.6, 8.4, 9.5, 10.4; rock 9.3, 12.3, 13.5, 15.1, 16.4; foam 9.4, 12.1, 13.4, 14.7, 15.7; glints 18.2, 22.0, 23.3, 25.0, 26.4; around the sun disc 1.19, 1.22, 1.22, 1.24, 1.25 (no ring). At 75 % internal resolution (960 x 540 upscaled) the ratios are the same within 0.04.

The old fixed sharpening equals about 30 % of the new scale on these tiles. On static regions of the stone view it equals 29 to 50 %, depending on the region (the fixed 0.9 gives 1.36 to 1.46 times the unsharpened mean |Laplacian| there, 75 % gives 1.10 to 1.29 times the old). 75 % is plainly crisper at 1:1: 1.10 to 1.29 times the old look's mean |Laplacian| on the stone view, 1.19 to 1.24 times in the table above and 1.14 (glints) to 1.25 (sand grain) in the crops. No halo at the sun, the glints or foam edges at any strength; overshoot only at single pixel peaks. The jitter flicker grows with the sharpness, as it did before (the ratio flicker / sharpness is 1.09 before and 1.13 at 75 %), and stays below 0.22/255 per tile on average. At 100 % foam turns gritty in the upscaled picture.

The default is a matter of taste: 75 % is the crisper look, about 30 to 40 % gives back the look of the old fixed sharpening.

### Crawl in a slow pan

A still picture shows only the jitter; in motion the resolve takes in more of each new frame and the picture changes more from frame to frame. Measured in a later run: the frozen world, dynamic resolution off, a pan about the camera's own vertical axis at 0.5 and at 1.5 pixels a frame (in the middle of the picture, where the image moves as a whole), 24 frames to settle and 33 measured. Crawl is the mean |frame n + 2 shifted back by the motion (1 or 3 pixels) - frame n| over the central 192 x 192 pixels inside an 8 pixel border, in 8 bit levels of luma; the shift is exact at the centre and off by at most 0.03 pixels at the corners of the region. Two views: the stone view (rock in the middle) and the start view tilted down by 14.4 degrees (shallow water over sand with pebbles). Values for rock / shallows:

| | 0 % | 35 % | 75 % |
|---|---|---|---|
| Still: sharpness (mean abs Laplacian) | 4.55 / 4.79 | 6.40 / 6.73 | 7.92 / 8.38 |
| Still: jitter flicker, frame n to n + 2 | 0.022 / 0.026 | 0.033 / 0.042 | 0.044 / 0.053 |
| Pan of 0.5 px a frame: sharpness | 3.62 / 3.85 | 4.73 / 5.13 | 5.78 / 6.23 |
| Pan of 0.5 px a frame: crawl | 0.239 / 0.245 | 0.244 / 0.250 | 0.252 / 0.261 |
| Pan of 1.5 px a frame: sharpness | 4.38 / 3.66 | 5.66 / 4.81 | 6.93 / 5.83 |
| Pan of 1.5 px a frame: crawl | 0.296 / 0.257 | 0.312 / 0.270 | 0.324 / 0.279 |

In a pan the picture changes between frames about ten times as much as from the jitter of a still picture. The pass adds 2 to 5 % to that at 35 % and 5 to 9 % at 75 %, far less than the 29 to 33 % and 58 to 62 % it adds to the sharpness in motion: the noise of the moving resolve is apparently coarser than the 3 x 3 the pass works on. The still flicker doubles at 75 % (1.5 to 1.6 times at 35 %) but stays at 0.05 levels. Crawl is no reason against 75 %.

## Cost

The pass reads the picture once (the neighbours come from the cache) and writes it once: 16 bytes a pixel in rgba16float, 15 MB at 1280 x 720, 59 MB at 2560 x 1440, plus one texture of the output size (7 and 30 MB; for a photo one of its size for a moment, 8 bytes a pixel, 96 MB at 12 megapixels).

- Development PC, 1280 x 720, smoothed timestamps: 0.009 ms (the whole frame of the frozen world 1.37 ms, with the simulation 2.54 ms).
- 2560 x 1440, estimate: four times the pixels, about 0.04 ms on the same PC. A GPU with 100 GB/s of memory bandwidth (integrated) needs about 0.15 ms at 1280 x 720 and 0.6 ms at 2560 x 1440.

## Limits

- The strength does not follow the upscaling ratio: at 75 % internal resolution the same setting holds, although the picture is softer. The measured ratios hardly differ, so this was left.
- The underwater overlay (motes, bubbles, drops on the lens) is drawn before the pass and is sharpened with the scene; the clamp keeps that within its neighbourhood.
- Crawl was measured in pans of a frozen world. Moving water adds its own change from frame to frame, which the pass sharpens like any other detail.
- lab/underwater composes final.wgsl itself and runs without the pass.

## Sources

- T. Lottes, AMD FidelityFX Contrast Adaptive Sharpening, 2019: https://gpuopen.com/fidelityfx-cas/ and the source, https://github.com/GPUOpen-Effects/FidelityFX-CAS (ffx-cas/ffx_cas.h).
- AMD FidelityFX Super Resolution 1, RCAS: https://github.com/GPUOpen-Effects/FidelityFX-FSR (ffx-fsr/ffx_fsr1.h, `FsrRcasF`).
- B. Karis, "High Quality Temporal Supersampling", SIGGRAPH 2014, Advances in Real-Time Rendering: https://advances.realtimerendering.com/s2014/
- T. Lottes, "Optimized Reversible Tonemapper for Resolve", 2016: https://gpuopen.com/learn/optimized-reversible-tonemapper-for-resolve/ (the same squash idea, x / (1 + x), for resolves of HDR values).
- T. Sobotka, AgX: https://github.com/sobotka/AgX (the display curve that the squash follows).
