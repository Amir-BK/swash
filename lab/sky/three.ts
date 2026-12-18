/** Proof that the sky library behaves the same inside three.js: one renderer on the shared device, read back and compared. */
import {
  DirectionalLight, HalfFloatType, LightProbe, Mesh, MeshLambertNodeMaterial, NodeMaterial, NoToneMapping, OrthographicCamera, PlaneGeometry, RenderTarget, Scene, SphereGeometry,
  Vector3, WebGPURenderer,
} from 'three/webgpu';
import { attribute, normalWorld, normalize, positionWorld, reflect, uniform, vec3, vec4 } from 'three/tsl';
import { createSkyNodes } from '../../src/render/sky/nodes.ts';
import type { Sky } from '../../src/render/sky/sky.ts';

export interface ThreeView { forward: number[]; right: number[]; up: number[]; tanHalf: number; aspect: number; width: number; height: number }

type Tsl = any;

export class ThreeCheck {
  private constructor(private readonly renderer: WebGPURenderer, private readonly sky: Sky) {}

  static async create(device: GPUDevice, sky: Sky): Promise<ThreeCheck> {
    const renderer = new WebGPURenderer({ device, canvas: new OffscreenCanvas(1, 1) as never, antialias: false } as never);
    renderer.toneMapping = NoToneMapping;
    await renderer.init();
    return new ThreeCheck(renderer, sky);
  }

  private async read(scene: Scene, camera: OrthographicCamera, width: number, height: number): Promise<Uint16Array> {
    const target = new RenderTarget(width, height, { type: HalfFloatType, depthBuffer: true });
    this.renderer.setRenderTarget(target);
    this.renderer.render(scene, camera);
    this.renderer.setRenderTarget(null);
    const pixels = (await this.renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height)) as unknown as Uint16Array;
    target.dispose();
    return pixels;
  }

  /** Background with stars, clouds, moon and solar disc. Half float RGBA, top row first. */
  background(view: ThreeView): Promise<Uint16Array> {
    const nodes = createSkyNodes(this.sky);
    const v = (a: number[]): Tsl => uniform(new Vector3(...(a as [number, number, number])));
    const at = attribute('position', 'vec3') as Tsl;
    const material = new NodeMaterial();
    material.vertexNode = vec4(at.xy, 0, 1) as never;
    const ndc = (at.xy as Tsl).toVarying();
    const dir = normalize((v(view.forward) as Tsl).add(v(view.right).mul(ndc.x.mul(view.tanHalf * view.aspect))).add(v(view.up).mul(ndc.y.mul(view.tanHalf))) as never);
    const pixelAngle = (2 * view.tanHalf) / view.height;
    material.fragmentNode = vec4((nodes.background(dir as never, pixelAngle) as Tsl).add(nodes.sunDisc(dir as never, pixelAngle)), 1) as never;
    const scene = new Scene();
    const quad = new Mesh(new PlaneGeometry(2, 2), material);
    quad.frustumCulled = false;
    scene.add(quad);
    return this.read(scene, new OrthographicCamera(-1, 1, 1, -1, 0, 1), view.width, view.height);
  }

  /**
   * White spheres lit in two ways, seen along -Z: by the irradiance node plus sun, and by a stock
   * three.js material with a LightProbe and a DirectionalLight fed from the CPU values.
   */
  async spheres(size: number): Promise<{ nodes: Uint16Array; standard: Uint16Array; metal: Uint16Array }> {
    const { sky } = this;
    const nodes = createSkyNodes(sky);
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    camera.position.z = 5;
    const render = (material: NodeMaterial, ...lights: (LightProbe | DirectionalLight)[]): Promise<Uint16Array> => {
      const scene = new Scene();
      scene.add(new Mesh(new SphereGeometry(0.9, 128, 64), material), ...lights);
      return this.read(scene, camera, size, size);
    };
    const own = new NodeMaterial();
    const normal = normalize(normalWorld as never) as Tsl;
    // Same light as below, written out by hand.
    const direct = (vec3(...sky.key.illuminance) as Tsl).mul(normal.dot(vec3(...sky.key.direction)).max(0));
    own.fragmentNode = vec4((nodes.irradiance(normal) as Tsl).add(direct).mul(0.8 / Math.PI), 1) as never;
    const standard = new MeshLambertNodeMaterial();
    standard.color.setRGB(0.8, 0.8, 0.8);
    const probe = new LightProbe();
    probe.sh.fromArray(Array.from(sky.ambient.sh));
    const sun = new DirectionalLight();
    sun.color.setRGB(...sky.key.illuminance);
    sun.position.set(...sky.key.direction).multiplyScalar(10);
    const metal = new NodeMaterial();
    const eye = normalize((positionWorld as Tsl).sub(vec3(0, 0, 50)) as never);
    metal.fragmentNode = vec4(nodes.reflection(reflect(eye as never, normal) as never, 0.2) as never, 1) as never;
    return { nodes: await render(own), standard: await render(standard, probe, sun), metal: await render(metal) };
  }
}
