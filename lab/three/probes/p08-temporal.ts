/** 8. Temporal anti-aliasing: own resolve against three's nodes, with and without RenderPipeline, and custom motion vectors. */
import { Mesh, NodeMaterial, PerspectiveCamera, PlaneGeometry, QuadMesh, RenderPipeline, Scene, type RenderTarget, type WebGPURenderer } from 'three/webgpu';
import { attribute, mrt, output, pass, passTexture, positionLocal, rtt, uniform, vec2, vec3, vec4, velocity } from 'three/tsl';
import { traa } from 'three/addons/tsl/display/TRAANode.js';
import { fragCoord, named, result, shader, type Tsl } from '../bridge.ts';
import { FrameData, jitterOf } from '../frame.ts';
import { LabSurface, surfaceMaterial } from '../surface.ts';
import { Taa, type Resolver } from '../taa.ts';
import { sceneTarget } from '../targets.ts';
import { ThreeTemporal } from '../temporal.ts';
import { floatTarget, readTarget, type Probe } from './kit.ts';

const SIZE = 64;
const EdgeVertex = result('EdgeVertex', { clip: 'vec4', now: 'vec3', before: 'vec3' });

/** A white half plane with a slanted edge in front of black; the picture spans 2 x 2 metres. */
class Edge {
  readonly frame: FrameData;
  readonly target = sceneTarget(SIZE, SIZE);
  readonly shift = uniform(0);
  readonly shiftBefore = uniform(0);
  private readonly scene = new Scene();

  constructor(device: GPUDevice, private readonly renderer: WebGPURenderer) {
    this.frame = new FrameData(device, renderer);
    this.frame.camera.fov = 90;
    const place = shader(/* wgsl */`
fn probe_edge_vertex(p: vec3f, shift: f32, shiftBefore: f32) -> EdgeVertex {
  let f = F.value[0];
  let now = vec4f(p.x + 4.0 + 0.13 * p.y + shift, p.y, -1.0, 1.0);
  var o: EdgeVertex;
  o.clip = f.viewProj * now;
  o.now = (f.stableViewProj * now).xyw;
  o.before = (f.previousViewProj * vec4f(now.x - shift + shiftBefore, now.yzw)).xyw;
  return o;
}`, [EdgeVertex, this.frame.uses]);
    const shade = shader(/* wgsl */`
fn probe_edge(now: vec3f, before: vec3f) -> LabSurface {
  var o: LabSurface;
  o.colour = vec4f(1.0);
  o.motion = now.xy / now.z - before.xy / before.z;
  return o;
}`, [LabSurface]);
    const mesh = new Mesh(new PlaneGeometry(8, 8), surfaceMaterial({
      name: 'edge', varyings: { now: 'vec3', before: 'vec3' },
      vertex: () => place({ p: attribute('position', 'vec3') as Tsl, shift: this.shift, shiftBefore: this.shiftBefore }),
      fragment: (v) => shade(v),
    }));
    mesh.frustumCulled = false;
    this.scene.add(mesh);
  }

  /** 64 frames that end with the edge at shift 0, moving by `speed` pixels per frame. Returns the red channel. */
  async run(resolver: Resolver | null, speed: number): Promise<Float32Array> {
    resolver?.setSize(SIZE, SIZE);
    for (let i = 0; i < 64; i++) {
      this.shift.value = speed * (2 / SIZE) * (i - 63);
      this.shiftBefore.value = i ? speed * (2 / SIZE) * (i - 64) : this.shift.value;
      this.frame.begin(1 / 60, { width: SIZE, height: SIZE, outWidth: SIZE, outHeight: SIZE }, resolver ? jitterOf(i, resolver.phases) : [0, 0]);
      this.renderer.setRenderTarget(this.target);
      this.renderer.render(this.scene, this.frame.camera);
      resolver?.render(this.renderer);
      this.frame.end();
    }
    return redOf(this.renderer, resolver ? resolver.latest : this.target);
  }

  /** Share of pixel (x, y) that the half plane covers at shift 0. */
  static coverage(x: number, y: number): number {
    let c = 0;
    for (let j = 0; j < 16; j++) for (let i = 0; i < 16; i++) {
      const wx = ((x + (i + 0.5) / 16) / SIZE) * 2 - 1, wy = 1 - ((y + (j + 0.5) / 16) / SIZE) * 2;
      if (wx > 0.13 * wy) c++;
    }
    return c / 256;
  }

  /** Root mean square error over the pixels next to the edge. */
  static error(px: Float32Array): number {
    let e = 0, count = 0;
    for (let y = 4; y < SIZE - 4; y++) for (let x = 4; x < SIZE - 4; x++) {
      const want = Edge.coverage(x, y);
      if (Edge.coverage(x - 1, y) === want && Edge.coverage(x + 1, y) === want) continue;
      e += (px[y * SIZE + x] - want) ** 2;
      count++;
    }
    return Math.sqrt(e / count);
  }
}

/** Red channel of a half float target. */
async function redOf(renderer: WebGPURenderer, t: RenderTarget, index = 0): Promise<Float32Array> {
  const copy = floatTarget(t.width, t.height);
  const m = new NodeMaterial();
  m.fragmentNode = shader('fn probe_copy(px: vec4f) -> vec4f { return textureLoad(probeSource, vec2i(px.xy), 0); }', [named('probeSource', t.textures[index])])({ px: fragCoord });
  renderer.setRenderTarget(copy);
  new QuadMesh(m).render(renderer);
  renderer.setRenderTarget(null);
  const px = await readTarget(renderer, copy);
  copy.dispose();
  m.dispose();
  return px.filter((_, i) => i % 4 === 0);
}

export const probes: Probe[] = [
  {
    id: '8.1', title: 'slanted edge, 64 x 64, 64 frames: RMS error against exact coverage, hand-made RenderTarget',
    async run({ device, renderer }, t) {
      renderer.setSize(SIZE, SIZE, false); // TAAUNode and the depth copy of TRAANode look at the drawing buffer size
      const candidates: Record<string, (e: Edge) => Resolver | null> = {
        none: () => null,
        Taa: (e) => new Taa(e.frame, e.target),
        TRAANode: (e) => new ThreeTemporal('traa', e.frame, e.target),
        TAAUNode: (e) => new ThreeTemporal('taau', e.frame, e.target),
      };
      const still: Record<string, number> = {};
      for (const [name, make] of Object.entries(candidates)) {
        const errors: string[] = [];
        for (const speed of [0, 0.37, 1, 3.3]) {
          const edge = new Edge(device, renderer);
          const e = Edge.error(await edge.run(make(edge), speed));
          if (speed === 0) still[name] = e;
          errors.push(`${speed} px: ${e.toFixed(3)}`);
        }
        t.note(`${name.padEnd(9)} ${errors.join('   ')}`);
      }
      t.isTrue('a resting edge converges with all three', still.Taa < 0.06 && still.TRAANode < 0.06 && still.TAAUNode < 0.06);

      // Trap: the obvious way to hand a RenderTarget to TRAANode switches the anti-aliasing off without any error.
      const edge = new Edge(device, renderer);
      const broken = new ThreeTemporal('traa', edge.frame, edge.target) as any;
      broken.node.beautyNode = passTexture({ renderTarget: edge.target } as never, edge.target.texture as never);
      t.isTrue('traa(passTexture(...)) is broken: PassTextureNode.clone() loses offset(), so the history box is one pixel', Edge.error(await edge.run(broken, 0)) > 0.25);
      const repaired = new Edge(device, renderer);
      const copied = new ThreeTemporal('traa', repaired.frame, repaired.target) as any;
      copied.node.beautyNode = rtt(passTexture({ renderTarget: repaired.target } as never, repaired.target.texture as never) as never);
      t.near('traa(rtt(effect)) repairs it at the price of a copy', Edge.error(await repaired.run(copied, 0)), 0, 0.06);

      const taau = new ThreeTemporal('taau', new Edge(device, renderer).frame, edge.target) as any;
      for (let i = 0; i < 4; i++) taau.render(renderer);
      const lock = await redOf(renderer, taau.node._historyRenderTarget, 1);
      t.note(`TAAUNode: largest stored lock value after 4 frames ${Math.max(...lock)} (the resolve target has one attachment, the lock is computed but never kept)`);
      renderer.setSize(innerWidth, innerHeight, false);
    },
  },
  {
    id: '8.2', title: 'motion vectors in a PassNode: velocity is wrong for displaced vertices, material.mrtNode fixes it',
    async run({ renderer }, t) {
      renderer.setSize(SIZE, SIZE, false);
      const lift = uniform(0), liftBefore = uniform(0);
      const camera = new PerspectiveCamera(90, 1, 0.1, 100);
      const plane = (custom: boolean): Mesh => {
        const m = new NodeMaterial();
        m.positionNode = positionLocal.add(vec3(lift, 0, 0)) as never;
        m.colorNode = vec4(1, 1, 1, 1) as never;
        if (custom) m.mrtNode = mrt({ velocity: vec2(lift.sub(liftBefore), 0) }); // a plane 1 m away at fov 90: 1 m = 1 NDC
        const mesh = new Mesh(new PlaneGeometry(1, 1), m);
        mesh.position.set(0, custom ? 0.5 : -0.5, -1);
        return mesh;
      };
      const scene = new Scene();
      scene.add(plane(false), plane(true));
      const scenePass = pass(scene, camera);
      scenePass.setMRT(mrt({ output, velocity }));
      const motion = scenePass.getTexture('velocity'); // creates the attachment; without this call nothing is written
      const pipeline = new RenderPipeline(renderer, scenePass.getTextureNode('output'));
      for (const x of [0.1, 0.15]) {
        await new Promise(requestAnimationFrame);
        liftBefore.value = lift.value;
        lift.value = x;
        pipeline.render();
      }
      const px = await redOf(renderer, scenePass.renderTarget, scenePass.renderTarget.textures.indexOf(motion));
      const at = (y: number): number => px[y * SIZE + 34];
      t.near('default velocity: displaced position against the raw attribute, off by the whole displacement', at(48), 0.15, 2e-3);
      t.near('mrtNode of the material: the displacement of this frame only', at(16), 0.05, 2e-3);
      renderer.setSize(innerWidth, innerHeight, false);
    },
  },
  {
    id: '8.3', title: 'traa() in a RenderPipeline with reversed depth: jitter and history are automatic',
    async run({ renderer }, t) {
      renderer.setSize(SIZE, SIZE, false);
      const camera = new PerspectiveCamera(90, 1, 0.1, 100);
      const m = new NodeMaterial();
      m.colorNode = vec4(1, 1, 1, 1) as never;
      const mesh = new Mesh(new PlaneGeometry(8, 8), m);
      mesh.position.set(4, 0, -1);
      mesh.rotation.z = 0;
      const tilt = new Scene();
      tilt.rotation.z = -Math.atan(0.13);
      tilt.add(mesh);
      const scenePass = pass(tilt, camera);
      scenePass.setMRT(mrt({ output, velocity }));
      const node = traa(scenePass.getTextureNode('output'), scenePass.getTextureNode('depth') as never, scenePass.getTextureNode('velocity') as never, camera);
      const pipeline = new RenderPipeline(renderer, node as never);
      for (let i = 0; i < 64; i++) { await new Promise(requestAnimationFrame); pipeline.render(); }
      t.near('error on the same edge', Edge.error(await redOf(renderer, (node as any)._resolveRenderTarget)), 0, 0.06);
      renderer.setSize(innerWidth, innerHeight, false);
    },
  },
];
