# Spawned stones: what one more costs

Code: `src/app/spawn.ts` (`MAX_SPAWNED`), `src/render/BodyPool.ts` (`remove`), `src/physics/Engine.ts` (`remove`), `src/physics/Physics.ts` (`destroyBody`), `src/render/Solids.ts` (`SolidSet.remove`). Measuring: `node lab/physics/headless.ts crowd` and a `tools/shot.mjs` step script that spawns over a field 12 m wide in front of the start view.

## Up to 100 stay

The spawn menu (B) keeps up to 100 stones. The next one takes the place of the oldest. Before, the limit was 24, and 12 of each kind, and nobody had measured it.

The kind limit came from the body pool: it could not give a slot back. A stone that was taken away waited as a spare of its kind, so every kind needed its own limit to keep the pool from filling up. Now a stone that is taken away (Z, reset, or the oldest making room) gives back everything it held:

- its rigid body in Rapier,
- its body number, which the next body gets,
- its slot in the body pool,
- its instance in the set that draws it.

There are no spares and no limit per kind. Spawning and taking away can go on for as long as one plays. Every spawned stone kind has its own instance set with room for 100, because the scenery's sets are only as big as the scenery needs.

## Measured

RTX 5090 with a Ryzen 9 9950X3D, beach, quality medium, 1280 × 720. Stones of all six sizes are spread over the swash and the dry beach. "Landing" is the 1.2 s after the last of them was spawned, with six of them spawned every 0.1 s. "Settled" is 8 s later. The physics CPU is the time of the solver per frame. The beach itself has 103 bodies.

| spawned | awake, landing / settled | physics CPU ms, landing / settled | GPU ms, landing / settled |
|---|---|---|---|
| 0 | 1 / 7 | 0.4 / 0.7 | 1.89 / 1.92 |
| 25 | 18 / 8 | 1.0 / 0.6 | 1.99 / 1.81 |
| 50 | 36 / 10 | 1.6 / 0.9 | 1.89 / 1.84 |
| 100 | 82 / 57 | 4.0 / 1.9 | 3.34 / 1.95 |
| 200 | 177 / 139 | 4.8 / 3.8 | 7.43 / 2.10 |
| 300 | 248 / 234 | 7.8 / 7.2 | 17.35 / 2.18 |

- **Lying stones cost the GPU almost nothing.** Even 300 of them add 0.26 ms. That is their shadow (each body is drawn twice into the sun's shadow map), the map of solids and the sand's body maps. The stones themselves are drawn instanced, one draw per size and level of detail.
- **What costs is the solver, as long as stones move.** One awake stone costs about 0.028 ms of CPU per frame. A sleeping one costs about 0.002 ms. Stones in the swash do not sleep, because each wave moves them again. That is why 57 of 100 are still awake after 8 s.
- **Many stones landing at once also load the GPU.** Splashes, craters, sand that is thrown up, and the maps of moving bodies are drawn every frame. At 100 stones this was 1.4 ms on the 5090. It grows faster than the number of stones and is gone once they lie still.

Without the GPU (`lab/physics/headless.ts crowd`, the same 80 loose stones as the beach, swash over a slope), the medians per frame were:

| spawned | spread, landing | spread, later | in one heap, landing | in one heap, later |
|---|---|---|---|---|
| 24 | 0.58 | 0.16 | 0.73 | 0.26 |
| 50 | 0.89 | 0.62 | 1.15 | 0.26 |
| 100 | 1.45 | 0.30 | 2.18 | 1.31 |
| 200 | 2.38 | 1.83 | 3.71 | 3.67 |

A heap of 150 or more big stones does not come to rest within 10 s.

## Why 100

The limit is set for a mid-range computer, not for the 5090:

- A mid-range CPU (a six-core of the Ryzen 5 5600 or Core i5-12400 class) runs this single-threaded solver about 1.6 times slower.
- A mid-range graphics card (RTX 3060 or RX 6600 class) has a fifth to a quarter of the 5090's throughput.

At 100 stones:

- In the swash, the solver needs about 3 ms per frame on a mid-range CPU.
- While all 100 land at once, it needs about 6.5 ms, and the GPU about 6 ms more for a few seconds.

That still fits a 60 Hz frame (16.7 ms) beside the rest of the frame. A few stones spawned now and then cost nothing that can be measured.

At 200 stones:

- The swash alone keeps the solver at 6 ms on a mid-range CPU.
- A mass landing costs about 25 to 30 ms of GPU time.

That is noticeable, so 100 is the limit.

The probes answer 1024 ground points per frame, which is 24 per body, enough for 42 bodies a frame. With more stones awake, each one gets new answers every second or third frame and works on with the last ones (`Engine.ask`, `GroundPatch`). In the pictures with 100 stones, none had sunk into the sand or floated above it.
