/**
 * Low sun over a beach, calibrated with the numbers in docs/notes/look-targets.md: dry sand, its shadow and the colours
 * of both meet those targets, so stones can be judged in a known light.
 */
import {
  BackSide, Color, DirectionalLight, Mesh, MeshBasicNodeMaterial, MeshStandardNodeMaterial, PlaneGeometry, PMREMGenerator, Scene, SphereGeometry, Vector3, type WebGPURenderer,
} from 'three/webgpu';
import { cameraViewMatrix, mix, normalWorldGeometry, positionWorld, positionWorldDirection, smoothstep, vec3, vec4, wgslFn } from 'three/tsl';
import { SAND_ALBEDO } from '../../src/world/rocks/rockMaterial.ts';

/** Illuminance across the rays, linear rgb in the unit in which lit dry sand has luminance 0.25. */
const SUN = new Color(10.4, 8.0, 4.1);
/** Gain of the sky, so that shaded sand has a quarter of the luminance of lit sand. */
const SKY = 2.6;

export class Daylight {
  readonly sun = new DirectionalLight(0xffffff, 1);
  private readonly direction = new Vector3();

  constructor(private readonly scene: Scene, renderer: WebGPURenderer) {
    this.sun.color.copy(SUN);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(4096, 4096);
    scene.add(this.sun, this.sun.target);
    this.set(10.2, 50);

    const dome = (underside: boolean): Mesh => {
      const m = new MeshBasicNodeMaterial({ side: BackSide, depthWrite: false });
      const up = positionWorldDirection.y;
      const sky = mix(vec3(0.33, 0.37, 0.33), vec3(0.15, 0.25, 0.36), smoothstep(0, 0.16, up)).toVar();
      const high = mix(sky, vec3(0.03, 0.075, 0.19), smoothstep(0.1, 0.8, up));
      // Reflections from below see the sunlit beach.
      m.colorNode = mix(high, vec3(0.28, 0.205, 0.125), smoothstep(0.0, -0.06, up)) as never;
      if (!underside) m.colorNode = high as never;
      return new Mesh(new SphereGeometry(400, 48, 32), m);
    };
    const around = new Scene();
    around.add(dome(true));
    const blurred = new PMREMGenerator(renderer).fromScene(around, 0, 0.1, 1000);
    scene.environment = blurred.texture;
    scene.environmentIntensity = SKY;
    const visible = dome(false);
    visible.renderOrder = -1;
    scene.add(visible);
    scene.add(beach());
  }

  /** Degrees. Azimuth 0 = the sun stands behind the stones as seen from +z, 90 = it stands on the left. */
  set(elevation: number, azimuth: number): void {
    const e = (elevation * Math.PI) / 180, a = (azimuth * Math.PI) / 180;
    this.direction.set(-Math.sin(a) * Math.cos(e), Math.sin(e), -Math.cos(a) * Math.cos(e));
  }

  /** Fits the shadow map to what is on stage. */
  frame(centre: Vector3, radius: number): void {
    const c = this.sun.shadow.camera;
    this.sun.target.position.copy(centre);
    this.sun.position.copy(centre).addScaledVector(this.direction, radius * 4);
    this.sun.target.updateMatrixWorld();
    Object.assign(c, { left: -radius, right: radius, top: radius, bottom: -radius, near: radius * 0.5, far: radius * 9 });
    c.updateProjectionMatrix();
    this.sun.shadow.normalBias = radius * 0.0012;
    this.sun.shadow.bias = -0.0002;
    this.sun.shadow.radius = 2.5;
  }

  get toSun(): Vector3 { return this.direction; }
}

/** Plain sand: the colour of the beach, some grain and soft dents. */
function beach(): Mesh {
  const m = new MeshStandardNodeMaterial({ roughness: 0.95 });
  const sand = wgslFn(/* wgsl */`
fn lab_sand(p: vec3<f32>) -> vec4<f32> {
  let fade = 1.0 / (1.0 + length(fwidth(p.xz)) * 260.0);
  var h = vec3f(0.0);
  var f = 5.0;
  var a = 0.16;
  for (var i = 0; i < 4; i++) {
    let q = p.xz * f + f32(i) * 7.7;
    h += a * vec3f(cos(q.x + 1.3 * sin(q.y * 0.7)), 0.0, cos(q.y * 1.1 + 1.7 * sin(q.x * 0.6)));
    f *= 2.7;
    a *= 0.55;
  }
  let g = fract(sin(dot(floor(p.xz * 900.0), vec2f(12.9898, 78.233))) * 43758.5453) - 0.5;
  return vec4f(h.x * 0.35, 1.0 + 0.5 * g * fade + 0.06 * sin(p.x * 3.1 + 2.0 * sin(p.z * 2.3)), h.z * 0.35, 1.0);
}`);
  const s = (sand as unknown as (a: object) => { toVar(): { y: never; xz: never; x: never; z: never } })({ p: positionWorld }).toVar();
  m.colorNode = vec3(...SAND_ALBEDO.toArray()).mul(s.y) as never;
  m.normalNode = cameraViewMatrix.mul(vec4(normalWorldGeometry.add(vec3(s.x, 0, s.z)).normalize(), 0)).xyz as never;
  const mesh = new Mesh(new PlaneGeometry(400, 400, 1, 1).rotateX(-Math.PI / 2), m);
  mesh.receiveShadow = true;
  return mesh;
}
