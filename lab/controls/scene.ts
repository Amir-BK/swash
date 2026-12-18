/** Plain drawing of the mock world: sand with a metre grid, moving water, bodies, footprints, drops. */
import {
  BoxGeometry, BufferAttribute, BufferGeometry, Color, DirectionalLight, HemisphereLight, IcosahedronGeometry, InstancedMesh, Matrix4, Mesh,
  MeshBasicNodeMaterial, MeshStandardNodeMaterial, Object3D, PCFShadowMap, PerspectiveCamera, PlaneGeometry, Scene, Shape, ShapeGeometry, SphereGeometry, WebGPURenderer,
} from 'three/webgpu';
import { color, float, fract, fwidth, max, mix, normalize, dFdx, dFdy, cross, positionLocal, positionView, positionWorld, sin, smoothstep, uniform, vec3 } from 'three/tsl';
import { DOMAIN, type SandStamp, type SprayBurst } from '../../src/app/contracts.ts';
import type { MockWorld } from './MockWorld.ts';

const DROPS = 900;
const PRINTS = 400;

export interface LabScene {
  camera: PerspectiveCamera;
  renderer: WebGPURenderer;
  print(stamp: SandStamp): void;
  splash(burst: SprayBurst): void;
  /** Draws the world; `hovered` lights up. */
  draw(dt: number, hovered: number | null): Promise<void> | void;
}

export async function createScene(canvas: HTMLCanvasElement, world: MockWorld): Promise<LabScene> {
  const renderer = new WebGPURenderer({ canvas, antialias: true });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFShadowMap;
  await renderer.init();
  const camera = new PerspectiveCamera(55, 1, 0.05, 400);
  const scene = new Scene();
  scene.background = new Color(0xa9c4d4);
  const sun = new DirectionalLight(0xfff0d8, 2.6);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0015;
  Object.assign(sun.shadow.camera, { left: -11, right: 11, top: 11, bottom: -11, near: 1, far: 60 });
  scene.add(sun, sun.target, new HemisphereLight(0xc8e0f0, 0x9a8b70, 1.5));

  // Sand: vertices on the grid of the mock, so every stroke shows.
  const n = world.cells + 1;
  const position = new Float32Array(n * n * 3);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const c = j * n + i;
    position[c * 3] = (i / world.cells - 0.5) * DOMAIN;
    position[c * 3 + 1] = world.sand[c];
    position[c * 3 + 2] = (j / world.cells - 0.5) * DOMAIN;
  }
  const index = new Uint32Array(world.cells * world.cells * 6);
  let k = 0;
  for (let j = 0; j < world.cells; j++) for (let i = 0; i < world.cells; i++) {
    const c = j * n + i;
    index.set([c, c + n, c + 1, c + 1, c + n, c + n + 1], k);
    k += 6;
  }
  const ground = new BufferGeometry();
  const heights = new BufferAttribute(position, 3);
  ground.setAttribute('position', heights);
  ground.setIndex(new BufferAttribute(index, 1));
  const sand = new MeshStandardNodeMaterial({ roughness: 1 });
  const facet = normalize(cross(dFdx(positionView), dFdy(positionView)));
  sand.normalNode = facet;
  const line = max(
    smoothstep(fwidth(positionWorld.x).mul(1.3), float(0), fract(positionWorld.x.add(0.5)).sub(0.5).abs()),
    smoothstep(fwidth(positionWorld.z).mul(1.3), float(0), fract(positionWorld.z.add(0.5)).sub(0.5).abs()),
  ).mul(0.16);
  sand.colorNode = mix(mix(color(0x8a7458), color(0xd9c39a), smoothstep(0.02, 0.5, positionWorld.y)), color(0x4c4030), line);
  const beach = new Mesh(ground, sand);
  beach.receiveShadow = true;
  beach.frustumCulled = false;
  scene.add(beach);

  // Water: the same waves as MockWorld.sea.
  const time = uniform(0), on = uniform(1);
  const surface = new PlaneGeometry(DOMAIN, DOMAIN, 300, 300).rotateX(-Math.PI / 2);
  const x = positionLocal.x, z = positionLocal.z;
  const seaNode = sin(z.mul(0.62).add(x.mul(0.06)).sub(time.mul(0.97))).mul(0.11)
    .add(sin(z.mul(1.7).sub(x.mul(0.9)).sub(time.mul(2.1))).mul(0.035))
    .add(sin(x.mul(2.9).add(z.mul(1.1)).add(time.mul(2.6))).mul(0.02));
  const wet = new MeshStandardNodeMaterial({ roughness: 0.22, transparent: true, opacity: 0.56, depthWrite: false, side: 2 });
  wet.positionNode = vec3(x, seaNode.mul(on), z);
  wet.normalNode = facet;
  wet.colorNode = color(0x2c8a90);
  const water = new Mesh(surface, wet);
  water.frustumCulled = false;
  scene.add(water);

  const meshes: Mesh[] = [];
  const meshOf = (id: number): Mesh => {
    while (meshes.length <= id) {
      const b = world.bodies[meshes.length];
      const geometry = b.kind === 'box' ? new BoxGeometry(2 * b.half.x, 2 * b.half.y, 2 * b.half.z) : new SphereGeometry(b.half.x, 40, 24);
      const material = new MeshStandardNodeMaterial({ roughness: 0.8, color: b.kind === 'ball' ? 0xe8503a : b.fixed ? 0x5b5f60 : 0x7b7a72 });
      const mesh = new Mesh(geometry, material);
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.rotation.order = 'YXZ';
      meshes.push(mesh);
      scene.add(mesh);
    }
    return meshes[id];
  };

  // Footprints: sole and heel, longer than wide, big toe on the inner side.
  const foot = new Shape().moveTo(-0.5, 0).bezierCurveTo(-0.5, 0.17, -0.3, 0.16, -0.1, 0.13).bezierCurveTo(0.1, 0.12, 0.2, 0.2, 0.38, 0.17).bezierCurveTo(0.56, 0.12, 0.52, -0.16, 0.34, -0.18)
    .bezierCurveTo(0.1, -0.2, 0, -0.06, -0.12, -0.11).bezierCurveTo(-0.3, -0.16, -0.5, -0.17, -0.5, 0);
  const prints = new InstancedMesh(new ShapeGeometry(foot).rotateX(-Math.PI / 2), new MeshBasicNodeMaterial({ color: 0x4d3f2b, transparent: true, opacity: 0.55, depthWrite: false, side: 2 }), PRINTS);
  prints.count = 0;
  prints.frustumCulled = false;
  scene.add(prints);
  let printed = 0;
  const dummy = new Object3D();

  const drops = new InstancedMesh(new IcosahedronGeometry(1, 0), new MeshBasicNodeMaterial({ color: 0xf4fbff }), DROPS);
  drops.frustumCulled = false;
  const fly = Array.from({ length: DROPS }, () => ({ x: 0, y: -99, z: 0, vx: 0, vy: 0, vz: 0, r: 0 }));
  let dropped = 0;
  scene.add(drops);
  const m = new Matrix4();

  let width = 0, height = 0;
  return {
    camera,
    renderer,
    print(s) {
      const left = s.kind === 'foot-left';
      dummy.position.set(s.x, world.height(s.x, s.z) + 0.006, s.z);
      dummy.rotation.set(0, -s.angle, 0);
      dummy.scale.set(s.size, 1, s.size * (left ? -1 : 1));
      dummy.updateMatrix();
      prints.setMatrixAt(printed++ % PRINTS, dummy.matrix);
      prints.count = Math.min(PRINTS, printed);
      prints.instanceMatrix.needsUpdate = true;
    },
    splash(b) {
      for (let i = 0; i < Math.min(b.count, 90); i++) {
        const d = fly[dropped++ % DROPS];
        const a = Math.random() * 6.283, u = Math.sqrt(Math.random()), s = b.speed * (0.5 + 0.5 * Math.random());
        const jx = (Math.random() - 0.5) * 2 * b.spread, jy = (Math.random() - 0.5) * 2 * b.spread, jz = (Math.random() - 0.5) * 2 * b.spread;
        Object.assign(d, {
          x: b.position.x + Math.cos(a) * u * b.radius, y: b.position.y, z: b.position.z + Math.sin(a) * u * b.radius,
          vx: (b.direction.x + jx) * s, vy: (b.direction.y + jy) * s, vz: (b.direction.z + jz) * s, r: Math.max(0.003, b.size * 1.6),
        });
      }
    },
    draw(dt, hovered) {
      const w = canvas.clientWidth, h = canvas.clientHeight;
      if (w !== width || h !== height) {
        width = w; height = h;
        renderer.setPixelRatio(Math.min(2, devicePixelRatio));
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
      }
      time.value = world.time;
      on.value = world.waves ? 1 : 0;
      if (world.dirty) {
        const from = Math.max(0, world.dirty[0]), to = Math.min(world.cells, world.dirty[1]);
        for (let c = from * n; c < (to + 1) * n; c++) position[c * 3 + 1] = world.sand[c];
        heights.clearUpdateRanges();
        heights.addUpdateRange(from * n * 3, (to + 1 - from) * n * 3);
        heights.needsUpdate = true;
        world.dirty = null;
      }
      for (const b of world.bodies) {
        const mesh = meshOf(b.id);
        mesh.position.set(b.p.x, b.p.y, b.p.z);
        mesh.rotation.set(b.pitch, b.yaw, 0);
        (mesh.material as MeshStandardNodeMaterial).emissive.setHex(b.id === hovered ? 0x1c2a2c : 0);
      }
      for (let i = 0; i < DROPS; i++) {
        const d = fly[i];
        if (d.y > -50) { d.vy -= 9.81 * dt; d.x += d.vx * dt; d.y += d.vy * dt; d.z += d.vz * dt; if (d.y < world.height(d.x, d.z) - 0.02) d.y = -99; }
        m.makeScale(d.r, d.r, d.r).setPosition(d.x, d.y, d.z);
        drops.setMatrixAt(i, m);
      }
      drops.instanceMatrix.needsUpdate = true;
      sun.target.position.set(camera.position.x, 0, camera.position.z);
      sun.position.set(camera.position.x - 9, 14, camera.position.z - 11);
      renderer.render(scene, camera);
    },
  };
}
