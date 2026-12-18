/** Worn boulders for the lab: displaced spheres with smooth normals. */
import { BufferAttribute, BufferGeometry, IcosahedronGeometry, Vector3 } from 'three/webgpu';

const fract = (x: number): number => x - Math.floor(x);
const hash = (x: number, y: number, z: number): number => fract(Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453);

function noise(x: number, y: number, z: number): number {
  const i = [Math.floor(x), Math.floor(y), Math.floor(z)];
  const f = [x - i[0], y - i[1], z - i[2]].map((t) => t * t * (3 - 2 * t));
  let sum = 0;
  for (let c = 0; c < 8; c++) {
    const o = [c & 1, (c >> 1) & 1, c >> 2];
    sum += hash(i[0] + o[0], i[1] + o[1], i[2] + o[2]) * (o[0] ? f[0] : 1 - f[0]) * (o[1] ? f[1] : 1 - f[1]) * (o[2] ? f[2] : 1 - f[2]);
  }
  return sum * 2 - 1;
}

function shape(d: Vector3, seed: number): number {
  const at = (f: number, o: number): number => noise(d.x * f + seed * 13.7 + o, d.y * f + seed * 5.1, d.z * f - seed * 8.3);
  // Two flat cuts give the boulder faces, octaves wear them down.
  const cut = (nx: number, ny: number, nz: number, h: number): number => h / Math.max(d.x * nx + d.y * ny + d.z * nz, 0.01);
  const r = 1 + 0.28 * at(1.3, 0) + 0.12 * at(2.9, 9) + 0.05 * at(6.7, 17) + 0.022 * at(15, 23) + 0.010 * at(33, 31);
  return Math.min(r, cut(0.52, 0.80, 0.30, 0.86), cut(-0.82, 0.22, 0.53, 0.92), cut(0.2, 0.35, -0.91, 0.95));
}

export function rockGeometry(seed: number, detail: number): BufferGeometry {
  const base = new IcosahedronGeometry(1, detail);
  const pos = base.getAttribute('position');
  const out = new Float32Array(pos.count * 3);
  const normals = new Float32Array(pos.count * 3);
  const d = new Vector3();
  const t = new Vector3();
  const b = new Vector3();
  const point = (v: Vector3): Vector3 => v.clone().multiplyScalar(shape(v, seed));
  for (let i = 0; i < pos.count; i++) {
    d.fromBufferAttribute(pos, i).normalize();
    t.set(d.y, -d.x, 0.3).cross(d).normalize();
    b.crossVectors(d, t);
    const e = 0.012;
    const p = point(d);
    const n = point(t.clone().multiplyScalar(e).add(d).normalize()).sub(p).cross(point(b.clone().multiplyScalar(e).add(d).normalize()).sub(p)).normalize();
    p.multiply(new Vector3(1, 0.74, 0.88)).toArray(out, i * 3);
    n.divide(new Vector3(1, 0.74, 0.88)).normalize().toArray(normals, i * 3);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(out, 3));
  g.setAttribute('normal', new BufferAttribute(normals, 3));
  return g;
}
