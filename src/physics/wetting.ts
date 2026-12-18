/**
 * The water a loose stone carries. The beach tells a stone where water has been (the line the water climbed, the
 * film it poured over it), which fits one that lies where it was put; a stone that is thrown or carried out of the sea
 * takes its water with it, so the body keeps it: how wet, and up to which plane (Rigid.damp, Rigid.cut). The renderer
 * shows it with rock_wet_carried in world/rocks/rock.wgsl.
 *
 * Drying, as it looks on a beach: the film runs off in seconds (the drops come from Events.drip), the dark soak
 * stays and goes in patches, the hollows last. Granite on a warm beach is dry again after some four minutes, small
 * pebbles sooner, a big one later; the sand beside it, wetted high above the ground water, takes about as long
 * (`dries` in sim/sand/grid.wgsl, 100 to 450 s).
 */
import { clamp } from './math.ts';
import type { Rigid } from './Rigid.ts';

/** Extra over 1 of Rigid.damp while water runs over the stone. */
export const FILM = 0.08;
/** Seconds the film needs to run off. */
const FILM_TIME = 7;
/** Seconds from soaked to dry for a stone of 12 cm mean radius. */
const DRY_TIME = 240;

/** Seconds a soaked stone of this mean radius needs to dry. */
export const dryTime = (radius: number): number => DRY_TIME * clamp((radius / 0.12) ** 0.35, 0.5, 1.6);

/** Called once per frame for every loose stone, asleep or not. */
export function wetting(b: Rigid, dt: number): void {
  if (b.kind !== 'rock' && b.kind !== 'wood' && b.kind !== 'shell') return;
  if (b.submerged > 0.02 * b.shape.volume) dip(b);
  else if (b.damp > 1) b.damp = Math.max(1, b.damp - (dt * FILM) / FILM_TIME);
  else if (b.damp > 0) {
    // Evaporation slows as the pores empty: the last patches take longest. 1 to 0 in exactly dryTime.
    const T = dryTime(b.shape.meanRadius) / 1.45;
    b.damp = Math.max(0, b.damp - (dt * (0.45 + 0.55 * b.damp)) / T);
  }
}

/** The stone is in the water: what is below the water plane is wet, together with what was before. */
function dip(b: Rigid): void {
  const d = b.dipped, c = b.cut;
  if (b.damp > 0.05) {
    // Wet already: the same side, or less of it, adds nothing; any other side wets all of it.
    const same = c[0] * d[0] + c[1] * d[1] + c[2] * d[2] > 0.85;
    if (same && d[3] <= c[3]) { b.damp = Math.max(b.damp, 1 + FILM); return; }
    if (same) c[3] = d[3]; else c[3] = 1e3;
  } else c.set(d);
  b.damp = 1 + FILM;
}
