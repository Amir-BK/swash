/** The camera as plain numbers: rays through pixels and pixels of points, plus the bend at the water surface. */
import type { Vec3 } from '../contracts.ts';
import { put, vec } from './motion.ts';

const WATER_IOR = 1.333;

export class Lens {
  readonly eye = vec();
  yaw = 0;
  pitch = 0;
  /** Vertical, in degrees. */
  fov = 55;
  width = 1;
  height = 1;
  /** Counts the calls of `set`, so answers worked out for one camera can be reused until it moves. */
  version = 0;
  private sinYaw = 0;
  private cosYaw = 1;
  private sinPitch = 0;
  private cosPitch = 1;
  private tan = 0.5;

  set(eye: Vec3, yaw: number, pitch: number, fov: number, width: number, height: number): void {
    this.version++;
    put(this.eye, eye.x, eye.y, eye.z);
    this.yaw = yaw;
    this.pitch = pitch;
    this.fov = fov;
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.sinYaw = Math.sin(yaw);
    this.cosYaw = Math.cos(yaw);
    this.sinPitch = Math.sin(pitch);
    this.cosPitch = Math.cos(pitch);
    this.tan = Math.tan((fov * Math.PI) / 360);
  }

  /** Angle of one pixel in the middle of the picture. */
  get radiansPerPixel(): number { return (2 * this.tan) / this.height; }

  /** Unit vector from camera space (x right, y up, -z ahead) to the world. */
  rotate(x: number, y: number, z: number, out: Vec3 = vec()): Vec3 {
    const up = y * this.cosPitch - z * this.sinPitch;
    const back = y * this.sinPitch + z * this.cosPitch;
    return put(out, x * this.cosYaw + back * this.sinYaw, up, back * this.cosYaw - x * this.sinYaw);
  }

  /** Direction through a point of the element (CSS pixels) as the camera sees it: x right, y up, -z ahead. */
  local(px: number, py: number, out: Vec3 = vec()): Vec3 {
    const x = ((2 * px) / this.width - 1) * this.tan * (this.width / this.height);
    const y = (1 - (2 * py) / this.height) * this.tan;
    const n = 1 / Math.hypot(x, y, 1);
    return put(out, x * n, y * n, -n);
  }

  /** View ray through a point of the element. */
  ray(px: number, py: number, out: Vec3 = vec()): Vec3 {
    this.local(px, py, out);
    return this.rotate(out.x, out.y, out.z, out);
  }

  /** Pixel of a world point; false when it lies behind the camera. */
  project(x: number, y: number, z: number, out: { x: number; y: number }): boolean {
    const dx = x - this.eye.x, dy = y - this.eye.y, dz = z - this.eye.z;
    const right = dx * this.cosYaw - dz * this.sinYaw;
    const back = dx * this.sinYaw + dz * this.cosYaw;
    const up = dy * this.cosPitch + back * this.sinPitch;
    const ahead = dy * this.sinPitch - back * this.cosPitch;
    if (ahead < 0.03) return false;
    const k = this.height / (2 * this.tan * ahead);
    out.x = this.width / 2 + right * k;
    out.y = this.height / 2 - up * k;
    return true;
  }
}

/** Where the bent view ray meets the bed below a point of the calm surface. Mirrors the refraction in water.wgsl. */
export function refractToBed(surface: Vec3, direction: Vec3, depth: number, out: Vec3 = vec()): Vec3 {
  const eta = 1 / WATER_IOR;
  const cos = Math.max(0, -direction.y);
  const down = Math.sqrt(1 - eta * eta * (1 - cos * cos));
  const reach = Math.min(depth / Math.max(down, 0.25), 6);
  return put(out, surface.x + direction.x * eta * reach, surface.y - down * reach, surface.z + direction.z * eta * reach);
}

/** Point of the water surface through which a spot on the bed is seen: the inverse of `refractToBed`. */
export function apparentPoint(eye: Vec3, bed: Vec3, level: number, out: Vec3 = vec()): Vec3 {
  const depth = level - bed.y;
  if (depth <= 0.002 || eye.y <= level + 0.01) return put(out, bed.x, bed.y, bed.z);
  const t = (eye.y - level) / (eye.y - bed.y);
  put(out, eye.x + (bed.x - eye.x) * t, level, eye.z + (bed.z - eye.z) * t);
  const d = vec();
  const hit = vec();
  for (let i = 0; i < 5; i++) {
    const n = Math.hypot(out.x - eye.x, level - eye.y, out.z - eye.z);
    put(d, (out.x - eye.x) / n, (level - eye.y) / n, (out.z - eye.z) / n);
    refractToBed(out, d, depth, hit);
    out.x += (bed.x - hit.x) * 0.9;
    out.z += (bed.z - hit.z) * 0.9;
  }
  return out;
}
