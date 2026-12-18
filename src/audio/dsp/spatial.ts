/**
 * Binaural rendering with a spherical head after Brown and Duda (1998):
 * interaural time difference, a one-pole head shadow per ear, and a tone split
 * that darkens what is behind the listener and what is far away.
 */
import { BLOCK, TAU, clamp, flush, followCoef, lowpassCoef } from './math.ts';

const HEAD_RADIUS = 0.0875;
const SPEED_OF_SOUND = 343;
const HEAD_SECONDS = HEAD_RADIUS / SPEED_OF_SOUND;
/** Corner of the head shadow filter, 2c/a in rad/s. */
const SHADOW_HZ = (2 * SPEED_OF_SOUND) / HEAD_RADIUS / TAU;
/** Corners of the low/mid/high split used for the front/back cue and for distance. */
const MID_HZ = 750;
const HIGH_HZ = 3200;

/** Smoothed head position and orientation. */
export class Pose {
  x = 0; y = 1.7; z = 0;
  /** Unit vector through the right ear. */
  rightX = 1; rightZ = 0;
  forwardX = 0; forwardY = 0; forwardZ = -1;
  /** Horizontal and vertical movement in m/s. */
  speed = 0;
  /** Counts cuts and teleports, so that others can forget what they learned about the old place. */
  jumps = 0;
  private yaw = -Math.PI / 2;
  private pitch = 0;
  private targetYaw = -Math.PI / 2;
  private targetPitch = 0;
  private tx = 0; private ty = 1.7; private tz = 0;
  private fresh = true;
  private readonly follow: number;
  private readonly speedFollow: number;
  private readonly rate: number;

  constructor(blockRate: number) {
    this.rate = blockRate;
    this.follow = followCoef(0.022, blockRate);
    this.speedFollow = followCoef(0.18, blockRate);
  }

  setTarget(x: number, y: number, z: number, fx: number, fy: number, fz: number): void {
    const horizontal = Math.sqrt(fx * fx + fz * fz);
    const length = Math.sqrt(horizontal * horizontal + fy * fy);
    // Looking straight down leaves the heading undefined; keep the last one.
    if (horizontal > 0.02 * length && length > 0) this.targetYaw = Math.atan2(fz, fx);
    if (length > 0) this.targetPitch = Math.atan2(fy, horizontal);
    const jump = Math.abs(x - this.tx) + Math.abs(y - this.ty) + Math.abs(z - this.tz);
    this.tx = x; this.ty = y; this.tz = z;
    if (this.fresh || jump > 4) {
      this.x = x; this.y = y; this.z = z;
      this.jumps++;
      if (this.fresh) { this.yaw = this.targetYaw; this.pitch = this.targetPitch; }
      this.fresh = false;
    }
  }

  update(): void {
    const k = this.follow;
    const dx = (this.tx - this.x) * k;
    const dy = (this.ty - this.y) * k;
    const dz = (this.tz - this.z) * k;
    this.x += dx; this.y += dy; this.z += dz;
    const v = Math.min(8, Math.sqrt(dx * dx + dy * dy + dz * dz) * this.rate);
    this.speed += (v - this.speed) * this.speedFollow;
    let turn = this.targetYaw - this.yaw;
    turn -= TAU * Math.round(turn / TAU);
    this.yaw += turn * k;
    this.pitch += (this.targetPitch - this.pitch) * k;
    const c = Math.cos(this.yaw);
    const s = Math.sin(this.yaw);
    const cp = Math.cos(this.pitch);
    this.rightX = -s; this.rightZ = c;
    this.forwardX = c * cp; this.forwardY = Math.sin(this.pitch); this.forwardZ = s * cp;
  }
}

/**
 * Direction of a source and what the head makes of it. The numbers travel inside this
 * object because the audio thread must not allocate, and arguments may end up on the heap.
 */
export interface Cues {
  /** Unit vector from the head to the source in world space. */
  x: number; y: number; z: number;
  /** Seconds by which the left ear lags the right one, negative when the source is on the left. */
  itd: number;
  /** High frequency weight of the shadow filter per ear: 2 = facing the ear, 0.1 = deep in the shadow. */
  shadowL: number;
  shadowR: number;
  /** Front/back tone, linear gains above MID_HZ and HIGH_HZ. */
  mid: number;
  high: number;
}

export const makeCues = (): Cues => ({ x: 0, y: 0, z: -1, itd: 0, shadowL: 0.76, shadowR: 0.76, mid: 1, high: 1 });

const shadowAt = (incidence: number): number => 1.05 + 0.95 * Math.cos(1.2 * incidence);

/** Fills in what the two ears hear from the direction `x`, `y`, `z` of `out`. */
export function cuesFor(pose: Pose, out: Cues): void {
  const { x, y, z } = out;
  const lateral = clamp(x * pose.rightX + z * pose.rightZ, -1, 1);
  const front = x * pose.forwardX + y * pose.forwardY + z * pose.forwardZ;
  const right = Math.acos(lateral);
  out.itd = HEAD_SECONDS * (lateral + Math.PI / 2 - right);
  out.shadowR = shadowAt(right);
  out.shadowL = shadowAt(Math.PI - right);
  out.mid = 1 - 0.06 * front;
  out.high = 0.825 + 0.275 * front;
}

/** Magnitude of the head shadow filter at one frequency, used for narrow band grains. */
export function shadowGain(shadow: number, hz: number): number {
  const x = hz / SHADOW_HZ;
  return Math.sqrt((1 + shadow * shadow * x * x) / (1 + x * x));
}

/** Gain of the tone split at one frequency. */
export function toneGain(mid: number, high: number, hz: number): number {
  const h = (hz * hz) / (hz * hz + HIGH_HZ * HIGH_HZ);
  const m = (hz * hz) / (hz * hz + MID_HZ * MID_HZ);
  return 1 + (mid - 1) * m + (high - mid) * h;
}

/** Samples of the past kept for the delayed ear, enough for 0.66 ms at 96 kHz. */
const HISTORY = 80;
/** The interpolator looks two samples ahead, so both ears run that much late. */
const AHEAD = 2;

/** Renders one mono block to both ears. All parameters glide over the block, so turning never clicks. */
export class Spatializer {
  private readonly line = new Float64Array(HISTORY + BLOCK);
  private mid = 0; private high = 0;
  private lag = 0;
  private shL = 0.76; private shR = 0.76;
  private midT = 0; private highT = 0;
  private lagT = 0;
  private shLT = 0.76; private shRT = 0.76;
  private t1 = 0; private t2 = 0;
  private pL = 0; private pR = 0;
  private readonly rate: number;
  private readonly kMid: number;
  private readonly kHigh: number;
  private readonly kShadow: number;

  constructor(sampleRate: number) {
    this.rate = sampleRate;
    this.kMid = lowpassCoef(MID_HZ, sampleRate);
    this.kHigh = lowpassCoef(HIGH_HZ, sampleRate);
    this.kShadow = lowpassCoef(SHADOW_HZ, sampleRate);
  }

  /** New target for the end of the next block. */
  aim(cues: Cues): void {
    this.midT = cues.mid;
    this.highT = cues.high;
    const limit = HISTORY - AHEAD - 2;
    this.lagT = clamp(cues.itd * this.rate, -limit, limit);
    this.shLT = cues.shadowL;
    this.shRT = cues.shadowR;
  }

  /** Jump to the current target, for a source that starts from silence. */
  snap(): void {
    this.mid = this.midT; this.high = this.highT;
    this.lag = this.lagT; this.shL = this.shLT; this.shR = this.shRT;
    this.t1 = this.t2 = this.pL = this.pR = 0;
    this.line.fill(0);
  }

  render(input: Float64Array, outL: Float64Array, outR: Float64Array): void {
    const line = this.line;
    const step = 1 / BLOCK;
    line.copyWithin(0, BLOCK, BLOCK + HISTORY);

    let { mid, high, t1, t2 } = this;
    const dMid = (this.midT - mid) * step;
    const dHigh = (this.highT - high) * step;
    const { kMid, kHigh } = this;
    for (let n = 0; n < BLOCK; n++) {
      const x = input[n];
      t1 += kMid * (x - t1);
      t2 += kHigh * (x - t2);
      line[HISTORY + n] = t1 + mid * (t2 - t1) + high * (x - t2);
      mid += dMid; high += dHigh;
    }
    this.mid = this.midT; this.high = this.highT;
    this.t1 = flush(t1); this.t2 = flush(t2);

    // Only the far ear is delayed. When a source crosses the median plane the
    // lag passes through zero, where both ears are identical and may swap roles.
    let lagEnd = this.lagT;
    if (this.lag * lagEnd < 0) lagEnd = 0;
    const leftIsFar = this.lag + lagEnd >= 0;
    const near = leftIsFar ? outR : outL;
    const far = leftIsFar ? outL : outR;
    let shNear = leftIsFar ? this.shR : this.shL;
    let shFar = leftIsFar ? this.shL : this.shR;
    const dNear = ((leftIsFar ? this.shRT : this.shLT) - shNear) * step;
    const dFar = ((leftIsFar ? this.shLT : this.shRT) - shFar) * step;
    let pNear = leftIsFar ? this.pR : this.pL;
    let pFar = leftIsFar ? this.pL : this.pR;
    let at = HISTORY - AHEAD - Math.abs(this.lag);
    const dAt = 1 - (Math.abs(lagEnd) - Math.abs(this.lag)) * step;
    const k = this.kShadow;
    for (let n = 0; n < BLOCK; n++) {
      const x = line[HISTORY - AHEAD + n];
      pNear += k * (x - pNear);
      near[n] += pNear + shNear * (x - pNear);
      shNear += dNear;

      // Four point Hermite interpolation keeps the top octave intact while the lag moves.
      const i = at | 0;
      const f = at - i;
      const a = line[i - 1], b = line[i], c = line[i + 1], d = line[i + 2];
      const c1 = 0.5 * (c - a);
      const c3 = 1.5 * (b - c) + 0.5 * (d - a);
      const y = ((c3 * f + (a - b + c1 - c3)) * f + c1) * f + b;
      pFar += k * (y - pFar);
      far[n] += pFar + shFar * (y - pFar);
      shFar += dFar;
      at += dAt;
    }
    this.lag = lagEnd;
    this.shL = this.shLT; this.shR = this.shRT;
    pNear = flush(pNear); pFar = flush(pFar);
    this.pL = leftIsFar ? pFar : pNear;
    this.pR = leftIsFar ? pNear : pFar;
  }
}
