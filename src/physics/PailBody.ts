/**
 * The bucket set down, as a body (see src/app/controls/pailWorld.ts): a cone frustum of the pail's outside,
 * its centre of mass where the pail and a good scoop of water have theirs. Its mass changes with the water,
 * through Physics.weighPail. The pool body only shapes the print in the sand and the water around it: what
 * is seen, and its shadow, is drawn by src/render/Pail.ts.
 */
import { BufferGeometry, LatheGeometry, Matrix4, Vector2, Vector3 } from 'three/webgpu';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Vec3 } from '../app/contracts.ts';
import { PAIL } from '../app/controls/pailWorld.ts';

const AROUND = 16;
/** The outside: the bottom ring and the rim, in a frame with the bottom's middle at the origin and the axis along y. */
export const PAIL_HULL = Float32Array.from({ length: AROUND * 6 }, (_, i) => {
  const k = Math.floor(i / 3), c = i % 3;
  const top = k >= AROUND;
  const a = (2 * Math.PI * (k % AROUND)) / AROUND + (top ? Math.PI / AROUND : 0);
  const r = top ? PAIL.rim + 0.004 : PAIL.bottom;
  return c === 0 ? r * Math.cos(a) : c === 1 ? (top ? PAIL.height : 0) : r * Math.sin(a);
});
/** Centre of mass of the thin pail with water in it, in the same frame. */
export const PAIL_CENTRE: Vec3 = { x: 0, y: 0.08, z: 0 };
/** Moments of inertia per kg about the axes of the frame, m²: between those of the empty pail and of a full one. */
export const PAIL_GYRATION: Vec3 = { x: 0.006, y: 0.007, z: 0.006 };

/** The same outside, closed, for the print in the sand and the solid map of the water. */
export function pailLow(): BufferGeometry {
  const points = [new Vector2(0, 0), new Vector2(PAIL.bottom, 0), new Vector2(PAIL.rim + 0.004, PAIL.height), new Vector2(0, PAIL.height)];
  return mergeVertices(new LatheGeometry(points, 20).deleteAttribute('normal').deleteAttribute('uv'));
}

/** World transform of the pail: origin at the middle of the bottom, y along `axis`, x along `side`. */
export function pailMatrix(bottom: Vec3, axis: Vec3, side: Vec3, out: Matrix4): Matrix4 {
  const y = new Vector3(axis.x, axis.y, axis.z).normalize();
  const x = new Vector3(side.x, side.y, side.z);
  x.addScaledVector(y, -x.dot(y));
  if (x.lengthSq() < 1e-8) x.set(1, 0, 0).addScaledVector(y, -y.x);
  x.normalize();
  const z = new Vector3().crossVectors(x, y);
  return out.makeBasis(x, y, z).setPosition(bottom.x, bottom.y, bottom.z);
}
