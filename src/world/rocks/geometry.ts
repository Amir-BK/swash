/** Quantised GLB files to plain float geometry in the units and axes of the object. */
import { BufferAttribute, BufferGeometry, Vector2, Vector3, type Mesh } from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);

/** All meshes of a file by node name. Floats, because physics and height maps read the same vertices. */
export async function readMeshes(file: ArrayBuffer): Promise<Map<string, BufferGeometry>> {
  const { scene } = await loader.parseAsync(file, '');
  scene.updateMatrixWorld(true);
  const out = new Map<string, BufferGeometry>();
  scene.traverse((node) => {
    const mesh = node as Mesh;
    // The loader makes names unique by numbering them; the original one sits in userData.
    if (mesh.isMesh) out.set((mesh.userData.name as string | undefined) ?? mesh.name, unquantised(mesh));
  });
  return out;
}

function unquantised(mesh: Mesh): BufferGeometry {
  const { position, normal, uv } = mesh.geometry.attributes;
  const g = new BufferGeometry();
  g.name = mesh.name;
  const p = new Float32Array(position.count * 3);
  const v = new Vector3();
  for (let i = 0; i < position.count; i++) v.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld).toArray(p, i * 3);
  g.setAttribute('position', new BufferAttribute(p, 3));
  if (normal) {
    const n = new Float32Array(normal.count * 3);
    for (let i = 0; i < normal.count; i++) v.fromBufferAttribute(normal, i).normalize().toArray(n, i * 3);
    g.setAttribute('normal', new BufferAttribute(n, 3));
  }
  if (uv) {
    const t = new Float32Array(uv.count * 2);
    const w = new Vector2();
    for (let i = 0; i < uv.count; i++) w.set(uv.getX(i), uv.getY(i)).toArray(t, i * 2);
    g.setAttribute('uv', new BufferAttribute(t, 2));
  }
  const index = mesh.geometry.index!;
  g.setIndex(new BufferAttribute(index.array.slice() as Uint16Array | Uint32Array, 1));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}
