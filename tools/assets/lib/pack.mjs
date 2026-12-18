/** Raw bake to GLB and manifest entry. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bounds, closedLow, convexHull, massProperties, openEdges, principalInertia, restPoses, simplified, splitAtSeams, surfaceArea } from './geometry.mjs';
import { writeGlb } from './glb.mjs';

const DENSITY = { large: 2650, medium: 2650, small: 2650, shell: 2300, wood: 520 };
const LOW_TRIANGLES = { large: 1400, medium: 900, small: 500, shell: 900, wood: 700 };

async function readMesh(dir) {
  const read = async (name, Type) => {
    const b = await readFile(join(dir, name));
    return new Type(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  };
  return { pos: await read('positions.f32', Float32Array), idx: await read('indices.u32', Uint32Array), uvs: await read('uvs.f32', Float32Array) };
}

/** Moves the centre of mass to the origin; returns everything physics needs. */
function settle(pos, idx) {
  const mass = massProperties(pos, idx);
  for (let i = 0; i < pos.length; i++) pos[i] -= mass.com[i % 3];
  const { min, max } = bounds(pos);
  let radius = 0;
  for (let i = 0; i < pos.length; i += 3) radius = Math.max(radius, Math.hypot(pos[i], pos[i + 1], pos[i + 2]));
  const principal = principalInertia(mass.inertia);
  return {
    dimensions: max.map((v, i) => v - min[i]),
    min,
    max,
    radius,
    volume: mass.volume,
    surfaceArea: surfaceArea(pos, idx),
    centerOfMass: [0, 0, 0],
    inertia: mass.inertia,
    principalInertia: principal.moments,
    principalRotation: principal.rotation,
  };
}

const check = (id, what, idx) => {
  const bad = openEdges(idx);
  if (bad) throw new Error(`${id}: ${what} has ${bad} open or inconsistent edges`);
};

export async function packSolid(recipe, dir) {
  const { pos, idx, uvs } = await readMesh(dir);
  check(recipe.id, 'scan', idx);
  const physics = settle(pos, idx);
  const lod0 = splitAtSeams(pos, idx, uvs);
  const triangles = idx.length / 3;
  const lod1 = simplified(lod0, Math.round(triangles / 4));
  const lod2 = simplified(lod0, Math.round(triangles / 16));
  const low = closedLow(pos, idx, LOW_TRIANGLES[recipe.sizeClass]);
  check(recipe.id, 'low mesh', low.index);
  const hull = convexHull(pos, 64);
  const hullMass = massProperties(hull.position, hull.index);
  const glb = await writeGlb([
    { name: 'lod0', ...lod0 },
    { name: 'lod1', ...lod1 },
    { name: 'lod2', ...lod2 },
    { name: 'low', position: low.position, index: low.index },
    { name: 'hull', position: hull.position, index: hull.index },
  ]);
  const count = (m) => m.index.length / 3;
  return {
    glb,
    entry: {
      id: recipe.id,
      sizeClass: recipe.sizeClass,
      source: recipe.source ? `Poly Haven ${recipe.source.model}, CC0` : 'procedural',
      scale: recipe.scale,
      density: DENSITY[recipe.sizeClass],
      ...physics,
      lods: [{ triangles, error: 0 }, { triangles: count(lod1), error: lod1.error }, { triangles: count(lod2), error: lod2.error }],
      low: { triangles: count(low), error: low.error },
      hull: { vertices: hull.position.length / 3, volume: hullMass.volume, gap: hull.gap },
      rest: restPoses(hull),
      flecks: { dark: recipe.fleck?.coverage ?? 0, pale: recipe.fleck?.pale ?? 0 },
      report: `tris ${triangles}/${count(lod1)}/${count(lod2)} low ${count(low)} hull ${hull.position.length / 3} (gap ${(hull.gap * 1000).toFixed(1)} mm)`,
    },
  };
}

/** All pebbles share one file and one set of maps; every shape is a node of its own plus a coarser twin. */
export async function packPebbles(recipe, dir, meta) {
  const { pos, idx, uvs } = await readMesh(dir);
  const meshes = [];
  const parts = meta.parts.map((p) => {
    const position = pos.slice(p.firstVertex * 3, (p.firstVertex + p.vertices) * 3);
    const index = idx.slice(p.firstTriangle * 3, (p.firstTriangle + p.triangles) * 3);
    const uv = uvs.slice(p.firstTriangle * 6, (p.firstTriangle + p.triangles) * 6);
    check(p.id, 'pebble', index);
    const physics = settle(position, index);
    const lod0 = splitAtSeams(position, index, uv);
    const lod1 = simplified(lod0, Math.round(p.triangles * 0.3));
    const hull = convexHull(position, 24);
    meshes.push({ name: `${p.id}_lod0`, ...lod0 }, { name: `${p.id}_lod1`, ...lod1 }, { name: `${p.id}_hull`, position: hull.position, index: hull.index });
    return {
      id: p.id,
      ...physics,
      lods: [{ triangles: p.triangles, error: 0 }, { triangles: lod1.index.length / 3, error: lod1.error }],
      hull: { vertices: hull.position.length / 3, gap: hull.gap },
      rest: restPoses(hull, 2),
    };
  });
  return {
    glb: await writeGlb(meshes),
    entry: { id: recipe.id, sizeClass: 'pebble', source: 'procedural', scale: recipe.scale, density: 2650, flecks: { dark: 0, pale: 0 }, parts, report: `${parts.length} shapes` },
  };
}
