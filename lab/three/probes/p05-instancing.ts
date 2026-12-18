/** 5. CDLOD patches: one small grid, N instances with a vec4 each, everything else in a custom vertex stage. */
import { BufferGeometry, DynamicDrawUsage, IndirectStorageBufferAttribute, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, NodeMaterial, OrthographicCamera, PlaneGeometry, Scene, StaticDrawUsage, StorageBufferAttribute } from 'three/webgpu';
import { attribute, cameraProjectionMatrix, cameraViewMatrix, Fn, instanceIndex, positionGeometry, storage, struct, varying, varyingProperty, vec4, vertexIndex, wgslFn } from 'three/tsl';
import { Kernel } from '../../../src/gpu/kernel.ts';
import { countGpuCalls, floatTarget, readTarget, type Probe } from './kit.ts';

/** Looks straight down on the unit square [0,1]^2 in xz; pixel (x, y) shows world (x/w, y/h). */
function topDown(): OrthographicCamera {
  const c = new OrthographicCamera(0, 1, 0, -1, 0, 10);
  c.position.set(0, 5, 0);
  c.up.set(0, 0, -1);
  c.lookAt(0, 0, 0);
  c.updateMatrixWorld();
  return c;
}

export const probes: Probe[] = [
  {
    id: '5.1', title: 'InstancedBufferGeometry with a vec4 per patch that changes every frame',
    async run({ device, renderer }, t) {
      const MAX = 64;
      const grid = new PlaneGeometry(1, 1, 8, 8).rotateX(-Math.PI / 2).translate(0.5, 0, 0.5);
      const geometry = new InstancedBufferGeometry();
      geometry.setIndex(grid.index);
      geometry.setAttribute('position', grid.getAttribute('position'));
      const patches = new InstancedBufferAttribute(new Float32Array(MAX * 4), 4);
      geometry.setAttribute('aPatch', patches);

      const VOut = struct({ clip: 'vec4', world: 'vec3', lod: 'float' }, 'ProbePatch');
      const place = wgslFn(/* wgsl */`
fn probe_patch(p: vec3f, patch_: vec4f, view: mat4x4f, proj: mat4x4f) -> ProbePatch {
  var o: ProbePatch;
  o.world = vec3f(patch_.x + p.x * patch_.z, 0.0, patch_.y + p.z * patch_.z);
  o.clip = proj * view * vec4f(o.world, 1.0);
  o.lod = patch_.w;
  return o;
}`, [VOut as never]);
      // Varyings of a custom vertex stage: declare them, then assign them inside the vertex function.
      const vWorld = varyingProperty('vec3', 'v_world'), vLod = varyingProperty('float', 'v_lod');
      const material = new NodeMaterial();
      material.vertexNode = Fn(() => {
        const v = (place as any)(positionGeometry, attribute('aPatch', 'vec4'), cameraViewMatrix, cameraProjectionMatrix).toVar();
        vWorld.assign(v.get('world'));
        vLod.assign(v.get('lod'));
        return v.get('clip');
      })() as never;
      material.fragmentNode = vec4((vWorld as any).xz, vLod, 1) as never;
      const mesh = new Mesh(geometry, material);
      mesh.frustumCulled = false;
      const scene = new Scene();
      scene.add(mesh);
      const camera = topDown();
      t.note(`vertex stage outputs: ${(await renderer.debug.getShaderAsync(scene, camera, mesh)).vertexShader!.split('\n').filter((l) => /@location/.test(l)).map((l) => l.trim()).join(' ')}`);
      const rt = floatTarget(8, 8, true);
      const frame = (list: number[][]): void => {
        list.forEach((p, i) => patches.set(p, i * 4));
        patches.clearUpdateRanges();
        patches.addUpdateRange(0, list.length * 4);
        patches.needsUpdate = true;
        geometry.instanceCount = list.length;
        renderer.setRenderTarget(rt);
        renderer.render(scene, camera);
        renderer.setRenderTarget(null);
      };
      frame([[0, 0, 0.5, 1], [0.5, 0.5, 0.5, 2]]);
      let px = await readTarget(renderer, rt);
      const at = (x: number, y: number): number[] => [...px.slice((y * 8 + x) * 4, (y * 8 + x) * 4 + 3)];
      t.near('patch 0 (world xz, lod)', at(1, 1), [0.1875, 0.1875, 1]);
      t.near('patch 1', at(6, 6), [0.8125, 0.8125, 2]);
      t.near('no patch there', at(6, 1), [0, 0, 0]);
      frame([[0, 0, 0.5, 1], [0.5, 0.5, 0.5, 2], [0.5, 0, 0.5, 3]]);
      px = await readTarget(renderer, rt);
      t.near('third patch after instanceCount 2 -> 3', at(6, 1), [0.8125, 0.1875, 3]);
      const n = await countGpuCalls(device, () => { for (let i = 0; i < 20; i++) frame(Array.from({ length: 1 + (i * 7) % 60 }, (_, k) => [k / 64, 0, 1 / 64, k])); });
      t.equal('20 frames with changing patch count: pipelines + buffers + bind groups created', n.createRenderPipeline + n.createBuffer + n.createBindGroup, 0);
      t.note(`writeBuffer calls in those 20 frames: ${n.writeBuffer}`);
      const passes = async (): Promise<number> => {
        patches.needsUpdate = true;
        return (await countGpuCalls(device, () => { renderer.setRenderTarget(rt); for (let i = 0; i < 5; i++) renderer.render(scene, camera); renderer.setRenderTarget(null); })).writeBuffer;
      };
      t.equal('five passes in one frame, needsUpdate set once: uploads', await passes(), 1);
      patches.setUsage(DynamicDrawUsage);
      t.equal('the same with DynamicDrawUsage: the whole array goes up in every pass', await passes(), 5);
      patches.setUsage(StaticDrawUsage);
      frame([]);
      px = await readTarget(renderer, rt);
      t.near('instanceCount 0 draws nothing', at(1, 1), [0, 0, 0]);
    },
  },
  {
    id: '5.2', title: 'instances written by raw compute: external storage buffer plus indirect draw',
    async run({ device, renderer }, t) {
      const COUNT = 16;
      const data = device.createBuffer({ label: 'particles', size: COUNT * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const args = device.createBuffer({ label: 'particles.args', size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC });
      const k = new Kernel(device, { label: 'particles', code: /* wgsl */`
@group(0) @binding(0) var<storage, read_write> data: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> args: array<u32, 4>;
@compute @workgroup_size(16) fn main(@builtin(global_invocation_id) i: vec3u) {
  data[i.x] = vec4f(f32(i.x % 4u) * 0.25, f32(i.x / 4u) * 0.25, 0.25, f32(i.x));
  if (i.x == 0u) { args = array<u32, 4>(6u, 10u, 0u, 0u); } // vertexCount, instanceCount, firstVertex, firstInstance
}` });
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      k.dispatch(pass, k.group({ data, args }), COUNT);
      pass.end();
      device.queue.submit([enc.finish()]);

      const backend = (renderer as any).backend;
      const instances = new StorageBufferAttribute(new Float32Array(COUNT * 4), 4);
      const indirect = new IndirectStorageBufferAttribute(new Uint32Array(4), 4);
      backend.get(instances).buffer = data; // must happen before the first render() that uses them
      backend.get(indirect).buffer = args;

      // No vertex attributes at all: corners come from vertex_index.
      const geometry = new BufferGeometry();
      geometry.setDrawRange(0, 6);
      geometry.setIndirect(indirect);
      const quad = wgslFn(/* wgsl */`
fn probe_sprite(i: u32, d: vec4f, vp: mat4x4f) -> vec4f {
  var c = array<vec2f, 6>(vec2f(0.0, 0.0), vec2f(0.0, 1.0), vec2f(1.0, 1.0), vec2f(0.0, 0.0), vec2f(1.0, 1.0), vec2f(1.0, 0.0));
  return vp * vec4f(d.x + c[i].x * d.z, 0.0, d.y + c[i].y * d.z, 1.0);
}`);
      const d = (storage(instances, 'vec4', COUNT) as any).toReadOnly().element(instanceIndex);
      const material = new NodeMaterial();
      material.vertexNode = (quad as any)(vertexIndex, d, cameraProjectionMatrix.mul(cameraViewMatrix));
      material.fragmentNode = vec4(varying(d.w as never, 'v_id') as never, 0, 0, 1) as never;
      const mesh = new Mesh(geometry, material);
      mesh.frustumCulled = false;
      const scene = new Scene();
      scene.add(mesh);
      const rt = floatTarget(4, 4, true);
      renderer.setClearColor(0xffffff, 1);
      renderer.setRenderTarget(rt);
      renderer.render(scene, topDown());
      renderer.setRenderTarget(null);
      renderer.setClearColor(0x000000, 0);
      const px = await readTarget(renderer, rt);
      t.near('10 of 16 instances drawn, ids from the raw buffer', Array.from({ length: 16 }, (_, i) => px[i * 4]).slice(0, 12), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 1, 1]);
    },
  },
];
