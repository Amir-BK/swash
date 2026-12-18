/** Stones for the bench: lumpy icospheres, plus one that can be thrown along a simple trajectory. */
import { BufferAttribute, IcosahedronGeometry, Matrix4, Quaternion, Vector3, type BufferGeometry } from 'three/webgpu';
import type { BodyPool, Shape } from '../../src/render/BodyPool.ts';

/** Deterministic lump field, so every capture shows the same stone. */
function lumps(x: number, y: number, z: number, seed: number): number {
  const w = (f: number, p: number): number => Math.sin(x * f + p + seed) * Math.sin(y * f * 1.13 + p * 1.7) * Math.sin(z * f * 0.91 + p * 2.3 + seed * 0.7);
  return 0.16 * w(2.1, 0.4) + 0.10 * w(3.7, 1.9) + 0.05 * w(7.3, 0.2) + 0.02 * w(15.1, 2.2);
}

export function stoneGeometry(detail: number, seed: number, squash = 0.78): BufferGeometry {
  const g = new IcosahedronGeometry(1, detail);
  const p = g.getAttribute('position') as BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const r = 1 + lumps(x, y, z, seed);
    p.setXYZ(i, x * r, y * r * squash, z * r * 0.92);
  }
  return g;
}

export function addShapes(pool: BodyPool, count = 4): Shape[] {
  return Array.from({ length: count }, (_, i) => pool.addShape([stoneGeometry(24, 1.7 * i + 0.6), stoneGeometry(10, 1.7 * i + 0.6)], stoneGeometry(8, 1.7 * i + 0.6)));
}

export function placement(x: number, y: number, z: number, radius: number, yaw: number): Matrix4 {
  return new Matrix4().compose(new Vector3(x, y, z), new Quaternion().setFromAxisAngle(new Vector3(0.1, 1, 0.05).normalize(), yaw), new Vector3(radius, radius, radius));
}
