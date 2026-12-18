/** Moving rigid bodies: motion vectors from the previous world matrix, and a map of their upper and lower edges. */
import {
  BufferGeometry, Color, CustomBlending, DoubleSide, FloatType, Group, IcosahedronGeometry, MaxEquation, Mesh, NearestFilter, NodeMaterial, OneFactor,
  OrthographicCamera, RenderTarget, RGFormat, SphereGeometry, Vector3, type Node, type Scene, type WebGPURenderer,
} from 'three/webgpu';
import { attribute, modelWorldMatrix, positionWorld, vec4 } from 'three/tsl';
import { fragCoord, previousWorldMatrix, result, shader } from './bridge.ts';
import type { FrameData } from './frame.ts';
import { LabSurface, surfaceMaterial } from './surface.ts';
import stoneCode from './stone.wgsl?raw';
import ballCode from './ball.wgsl?raw';

/** Layer 0 is drawn by the main camera. */
export const LAYER = { edges: 1, shadow: 2 } as const;
const EMPTY = -1000;

const BodyVertex = result('BodyVertex', { clip: 'vec4', world: 'vec3', normal: 'vec3', local: 'vec3', now: 'vec3', before: 'vec3' });

/** Deterministic lumpy stone. */
function stone(seed: number): BufferGeometry {
  const g = new IcosahedronGeometry(1, 24);
  const p = g.getAttribute('position'), v = new Vector3();
  const wave = (a: number, b: number, c: number, f: number): number => Math.sin(v.x * f + a * seed) * Math.sin(v.y * f * 1.1 + b * seed) * Math.sin(v.z * f * 0.9 + c * seed);
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i).normalize();
    const r = 1 + 0.20 * wave(1.3, 2.1, 3.7, 1.9) + 0.10 * wave(4.1, 0.7, 1.9, 4.3) + 0.025 * wave(2.2, 5.1, 0.3, 11);
    p.setXYZ(i, v.x * r, v.y * r * 0.72, v.z * r);
  }
  g.computeVertexNormals();
  return g;
}

export class Bodies {
  readonly group = new Group();
  readonly edges: RenderTarget;
  private readonly camera: OrthographicCamera;
  private readonly edgeMaterial = edgeMaterial();

  constructor(frame: FrameData, lit: Node[], readonly domain: number, mapSize: number) {
    const place = shader(/* wgsl */`
fn lab_body_vertex(position: vec3f, normal: vec3f, model: mat4x4f, modelBefore: mat4x4f) -> BodyVertex {
  let f = F.value[0];
  let world = model * vec4f(position, 1.0);
  var o: BodyVertex;
  o.clip = f.viewProj * world;
  o.world = world.xyz;
  o.normal = (model * vec4f(normal, 0.0)).xyz; // uniform scale only
  o.local = position;
  o.now = (f.stableViewProj * world).xyw;
  o.before = (f.previousViewProj * modelBefore * vec4f(position, 1.0)).xyw;
  return o;
}`, [BodyVertex, frame.uses]);
    const material = (name: string, code: string): NodeMaterial => {
      const shade = shader(code, [LabSurface, lit]);
      return surfaceMaterial({
        name, varyings: { world: 'vec3', normal: 'vec3', local: 'vec3', now: 'vec3', before: 'vec3' },
        vertex: () => place({ position: attribute('position', 'vec3'), normal: attribute('normal', 'vec3'), model: modelWorldMatrix, modelBefore: previousWorldMatrix }),
        fragment: (v) => shade({ ...v, px: fragCoord }),
      });
    };
    const rock = material('stone', stoneCode), ball = material('ball', ballCode);
    const add = (g: BufferGeometry, m: NodeMaterial, x: number, y: number, z: number, size: number, turn = 0): void => {
      const mesh = new Mesh(g, m);
      mesh.position.set(x, y, z);
      mesh.scale.setScalar(size);
      mesh.rotation.y = turn;
      mesh.userData.home = mesh.position.clone();
      mesh.layers.enable(LAYER.edges);
      mesh.layers.enable(LAYER.shadow);
      this.group.add(mesh);
    };
    const shapes = [stone(1), stone(2.7), stone(5.9)];
    add(shapes[0], rock, -1.5, 0.05, -1.6, 0.95, 0.4);
    add(shapes[1], rock, 2.1, 0.12, 0.9, 0.42, 1.9);
    add(shapes[2], rock, 2.9, 0.16, 1.7, 0.20, 0.2);
    add(shapes[2], rock, -3.4, 0.30, 2.6, 0.26, 2.4);
    add(new SphereGeometry(1, 64, 40), ball, 1.0, 0.02, -2.6, 0.36, 0);
    this.edges = new RenderTarget(mapSize, mapSize, { type: FloatType, format: RGFormat, depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter });
    this.edges.texture.name = 'edges';
    this.camera = mapCamera(domain, -10, 20);
    this.camera.layers.set(LAYER.edges);
  }

  /** The ball bobs, drifts and turns; one stone is lifted in and out of the water. */
  animate(time: number): void {
    const ball = this.group.children[4], home = ball.userData.home as Vector3;
    ball.position.set(home.x + 0.35 * Math.sin(time * 0.9), home.y + 0.10 * Math.sin(time * 2.3), home.z + 0.25 * Math.cos(time * 0.7));
    ball.rotation.set(0.9 * time, 0.3 * time, 0.4);
    const held = this.group.children[0], base = held.userData.home as Vector3;
    held.position.y = base.y + 0.18 * Math.max(0, Math.sin(time * 1.1));
    this.group.updateMatrixWorld(true);
  }

  renderEdges(renderer: WebGPURenderer, scene: Scene): void {
    const colour = renderer.getClearColor(new Color() as never) as unknown as Color, alpha = renderer.getClearAlpha();
    renderer.setClearColor(new Color(EMPTY, EMPTY, 0), 1);
    scene.overrideMaterial = this.edgeMaterial;
    renderer.setRenderTarget(this.edges);
    renderer.render(scene, this.camera);
    scene.overrideMaterial = null;
    renderer.setClearColor(colour, alpha);
  }
}

/** Looks down on a square of `size` metres around the origin; texel (i, j) matches uv = xz / size + 0.5. */
export function mapCamera(size: number, yMin: number, yMax: number): OrthographicCamera {
  const h = size / 2;
  const camera = new OrthographicCamera(-h, h, h, -h, 0, yMax - yMin);
  camera.position.set(0, yMax, 0);
  camera.up.set(0, 0, -1); // -z is up in the picture, so row 0 is z = -size / 2
  camera.lookAt(0, yMin, 0);
  camera.updateMatrixWorld();
  return camera;
}

/**
 * Writes (top, -bottom). MAX blending keeps the highest top and the lowest bottom of everything that covers a
 * texel, in one pass and without depth. Needs the feature float32-blendable for rg32float; rg16float always works.
 */
export function edgeMaterial(): NodeMaterial {
  const m = new NodeMaterial();
  m.name = 'edges';
  m.fragmentNode = vec4(positionWorld.y, positionWorld.y.negate(), 0, 1) as never;
  m.side = DoubleSide;
  m.depthTest = false;
  m.depthWrite = false;
  m.blending = CustomBlending;
  m.blendEquation = MaxEquation;
  m.blendSrc = OneFactor;
  m.blendDst = OneFactor;
  return m;
}
