/** Quantised, meshopt compressed GLB with one named node per mesh. */
import { Document, Logger, NodeIO } from '@gltf-transform/core';
import { EXTMeshoptCompression, KHRMeshQuantization } from '@gltf-transform/extensions';
import { prune, quantize, reorder } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

await MeshoptEncoder.ready;
await MeshoptDecoder.ready;

const io = new NodeIO()
  .registerExtensions([EXTMeshoptCompression, KHRMeshQuantization])
  .registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder });

/** @param {{ name: string, position: Float32Array, normal?: Float32Array, uv?: Float32Array, index: Uint32Array }[]} meshes */
export async function writeGlb(meshes) {
  const doc = new Document().setLogger(new Logger(Logger.Verbosity.ERROR));
  const buffer = doc.createBuffer();
  const scene = doc.createScene();
  for (const m of meshes) {
    const prim = doc.createPrimitive();
    const attribute = (name, type, array) => array && prim.setAttribute(name, doc.createAccessor().setType(type).setArray(array).setBuffer(buffer));
    attribute('POSITION', 'VEC3', m.position);
    attribute('NORMAL', 'VEC3', m.normal);
    attribute('TEXCOORD_0', 'VEC2', m.uv);
    const small = m.position.length / 3 < 65535;
    prim.setIndices(doc.createAccessor().setType('SCALAR').setArray(small ? Uint16Array.from(m.index) : m.index).setBuffer(buffer));
    scene.addChild(doc.createNode(m.name).setMesh(doc.createMesh(m.name).addPrimitive(prim)));
  }
  await doc.transform(
    reorder({ encoder: MeshoptEncoder, target: 'performance' }),
    quantize({ quantizePosition: 14, quantizeNormal: 10, quantizeTexcoord: 14, quantizationVolume: 'scene', cleanup: false }),
    // Only the unquantised copies are unused; named nodes and attributes all stay.
    prune({ keepAttributes: true, keepLeaves: true }),
  );
  doc.createExtension(EXTMeshoptCompression).setRequired(true).setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
  return io.writeBinary(doc);
}
