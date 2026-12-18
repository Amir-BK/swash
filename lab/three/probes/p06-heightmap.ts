/** 6. Upper and lower edge of rigid bodies, rendered from above into a float target that raw compute can read. */
import { BoxGeometry, Color, FloatType, HalfFloatType, Mesh, NearestFilter, NodeMaterial, PlaneGeometry, RenderTarget, RGFormat, Scene, SphereGeometry, WebGPURenderer, type TextureDataType } from 'three/webgpu';
import { cameraProjectionMatrix, cameraViewMatrix, positionLocal, vec3, vec4 } from 'three/tsl';
import { Kernel } from '../../../src/gpu/kernel.ts';
import { edgeMaterial, mapCamera } from '../bodies.ts';
import { type Probe } from './kit.ts';

const EMPTY = -1000;

export const probes: Probe[] = [
  {
    id: '6.1', title: 'rg32float / rg16float edges in one pass with MAX blending, selected by layer',
    async run({ device, renderer }, t) {
      const run = async (r: WebGPURenderer, type: TextureDataType, what: string): Promise<void> => {
        const scene = new Scene();
        const plain = new NodeMaterial();
        plain.fragmentNode = vec4(9, 9, 9, 9) as never;
        const ground = new Mesh(new PlaneGeometry(8, 8).rotateX(-Math.PI / 2), plain); // stays on layer 0 only
        const box = new Mesh(new BoxGeometry(2, 1, 2), plain);
        box.position.set(-2, 1.25, -2);
        const upper = new Mesh(new BoxGeometry(2, 0.5, 2), plain);
        upper.position.set(-2, 3, -2);
        const ball = new Mesh(new SphereGeometry(1, 64, 32), plain);
        ball.position.set(2, 0.5, 2);
        for (const m of [box, upper, ball]) m.layers.enable(1);
        scene.add(ground, box, upper, ball);

        const camera = mapCamera(8, -4, 12);
        camera.layers.set(1);
        const rt = new RenderTarget(64, 64, { type, format: RGFormat, depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter });
        const clear = r.getClearColor(new Color() as never), alpha = r.getClearAlpha();
        r.setClearColor(new Color(EMPTY, EMPTY, 0), 1);
        scene.overrideMaterial = edgeMaterial();
        r.setRenderTarget(rt);
        r.render(scene, camera);
        r.setRenderTarget(null);
        scene.overrideMaterial = null;
        r.setClearColor(clear as never, alpha);

        // The GPUTexture behind a three.js render target, for raw compute.
        const raw = (r as any).backend.get(rt.texture).texture as GPUTexture;
        const out = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const k = new Kernel(device, { label: 'read edges', code: /* wgsl */`
@group(0) @binding(0) var map: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> o: array<vec2f, 4>;
fn at(w: vec2f) -> vec2f { return textureLoad(map, vec2i((w / 8.0 + 0.5) * 64.0), 0).xy; }
@compute @workgroup_size(1) fn main() { o[0] = at(vec2f(-2.0, -2.0)); o[1] = at(vec2f(2.0, 2.0)); o[2] = at(vec2f(2.0, -2.0)); o[3] = vec2f(textureDimensions(map)); }` });
        const enc = device.createCommandEncoder();
        const pass = enc.beginComputePass();
        k.dispatch(pass, k.group({ map: raw, o: out }), 1);
        pass.end();
        const read = device.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        enc.copyBufferToBuffer(out, 0, read, 0, 32);
        device.queue.submit([enc.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const v = new Float32Array(read.getMappedRange().slice(0));
        t.note(`${what}: GPUTexture format ${raw.format}, usage ${raw.usage}`);
        t.near(`${what}: stacked boxes top 3.25, bottom 0.75`, [v[0], -v[1]], [3.25, 0.75], 2e-3);
        t.near(`${what}: ball top 1.5, bottom -0.5`, [v[2], -v[3]], [1.5, -0.5], 5e-3);
        t.near(`${what}: nothing there`, [v[4], v[5]], [EMPTY, EMPTY]);
      };
      t.note(`float32-blendable: ${device.features.has('float32-blendable')}`);
      await run(renderer, FloatType, 'rg32float, reversed depth renderer');
      await run(renderer, HalfFloatType, 'rg16float, reversed depth renderer');
      const other = new WebGPURenderer({ canvas: document.createElement('canvas'), device, reversedDepthBuffer: false } as never);
      await other.init();
      await run(other, FloatType, 'rg32float, standard depth renderer');
    },
  },
  {
    id: '6.2', title: 'scene.overrideMaterial: displacement survives in positionNode, not in vertexNode',
    async run({ renderer }, t) {
      const camera = mapCamera(8, -4, 12);
      const rt = new RenderTarget(8, 8, { type: FloatType, format: RGFormat, depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter });
      const centre = async (edit: (m: NodeMaterial) => void): Promise<number> => {
        const m = new NodeMaterial();
        m.fragmentNode = vec4(7) as never;
        edit(m);
        const mesh = new Mesh(new PlaneGeometry(4, 4).rotateX(-Math.PI / 2), m);
        const scene = new Scene();
        scene.add(mesh);
        scene.overrideMaterial = edgeMaterial();
        renderer.setRenderTarget(rt);
        renderer.render(scene, camera);
        renderer.setRenderTarget(null);
        const px = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 8, 8) as Float32Array;
        return px[(4 * 8 + 4) * 2];
      };
      t.near('positionNode lifts by 3 m: copied', await centre((m) => { m.positionNode = positionLocal.add(vec3(0, 3, 0)) as never; }), 3);
      t.near('vertexNode lifts by 3 m: ignored, the mesh is drawn flat', await centre((m) => { m.vertexNode = cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(positionLocal.add(vec3(0, 3, 0)) as never, 1)) as never; }), 0);
      t.near('allowOverride = false: the material draws itself', await centre((m) => { m.allowOverride = false; }), 7);
    },
  },
];
