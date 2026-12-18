/**
 * The body of the sand in the hand (src/physics/SandBalls.ts): a lumpy ball of the handful's volume, which the
 * hands carry and aim like a stone and whose shadow is the heap's. It is never drawn: the sand itself is grains,
 * drawn every frame by the spray (SPRAY_HEAP in src/render/spray), so in the hand it looks like what it is in the
 * air and on the beach.
 */
import { IcosahedronGeometry, type BufferGeometry } from 'three/webgpu';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Physics } from '../../physics/Physics.ts';
import { SandBalls, type SandBallLook } from '../../physics/SandBalls.ts';
import type { Shape } from '../BodyPool.ts';
import type { View } from '../View.ts';

/** Dents and bulges of a ball pressed by hand, on the unit sphere: the shape the physics carries. */
function lumps(x: number, y: number, z: number): number {
  return 0.2 * Math.sin(2.3 * x + 0.7) * Math.sin(1.9 * y + 2.1) * Math.sin(2.6 * z + 1.2)
    + 0.055 * Math.sin(5.1 * x + 1.9 * y + 0.3) * Math.sin(4.7 * z - 2.3 * y + 1.1)
    + 0.03 * Math.sin(9.3 * x - 4.1 * z + 2.0) * Math.sin(8.7 * y + 3.3 * x + 0.6);
}

function lumpy(detail: number, normals: boolean): BufferGeometry {
  const g = mergeVertices(new IcosahedronGeometry(1, detail).deleteAttribute('normal').deleteAttribute('uv'));
  const p = g.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const k = 1 + lumps(x, y, z);
    p.setXYZ(i, x * k, y * k, z * k);
  }
  if (normals) g.computeVertexNormals();
  return g;
}

class Look implements SandBallLook {
  readonly shape: Shape;

  constructor(physics: Physics) {
    this.shape = physics.simulation.pool.addShape([lumpy(3, true), lumpy(2, true)], lumpy(2, false));
  }
}

/** Gives the physics its sand in the hand. */
export function sandBalls(_view: View, physics: Physics): SandBalls {
  physics.sandBalls = new SandBalls(physics, new Look(physics));
  return physics.sandBalls;
}
