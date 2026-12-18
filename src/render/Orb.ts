/**
 * The water orbs of the hands (src/app/controls/Orb.ts): balls of clear sea water that swing, ripple and churn.
 * Drawn with the water, after the opaque picture, which they bend as a ball lens does: the ray goes in, across the
 * water and out again, bent twice, and what lies that way is looked up in the picture, or the sky where it leaves
 * it. The water on the way takes its colour as the sea does, by the length of that way: a hand of water is clear, an
 * orb of metres deep green. Its face mirrors the sky and the sun. Made while loading, so that the pipelines are
 * compiled with the others; hidden until an orb is there.
 */
import { FrontSide, IcosahedronGeometry, Mesh, NodeMaterial, Vector4 } from 'three/webgpu';
import { attribute, cameraProjectionMatrix, cameraViewMatrix, outputStruct, uniform, varying, vec4 } from 'three/tsl';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { MAX_ORBS, type OrbPose } from '../app/controls/Orb.ts';
import type { View } from './View.ts';
import { fragCoord, shader } from './wgsl.ts';

/** shape: centre, radius. stretch: unit axis, amount. wave: time, churn 0..1, seed. */
const LIBRARY = /* wgsl */ `
fn orb_ripple(u: vec3f, wave: vec4f) -> f32 {
  let t = wave.x;
  let s = wave.z;
  // Slow lobes that slosh round it all the time; faster ones and a fine chop while it is fed or has been hit.
  let low = sin(dot(u, vec3f(2.1, 1.3, -1.7)) * 2.0 + t * 2.1 + s) * sin(dot(u, vec3f(-1.1, 1.9, 1.4)) * 2.0 - t * 1.7 + 2.0 * s);
  let mid = sin(dot(u, vec3f(5.3, -3.1, 3.4)) + t * 4.3 + s) * sin(dot(u, vec3f(-3.6, 4.8, 4.2)) - t * 3.9);
  let fine = sin(dot(u, vec3f(11.0, 7.0, -9.0)) + t * 8.0 + s) * sin(dot(u, vec3f(-8.0, 10.0, 7.5)) - t * 7.0);
  return 0.012 * low + wave.y * (0.03 * low + 0.022 * mid + 0.008 * fine);
}

fn orb_point(u: vec3f, shape: vec4f, stretch: vec4f, wave: vec4f) -> vec3f {
  let r = shape.w * (1.0 + orb_ripple(u, wave));
  let a = stretch.xyz;
  let k = 1.0 + stretch.w;
  let along = dot(u, a);
  // Drawn out along the axis, thinner across: the volume stays.
  return shape.xyz + (a * along * k + (u - a * along) * inverseSqrt(k)) * r;
}
`;

const VERTEX = /* wgsl */ `fn orb_vertex(unit: vec3<f32>, shape: vec4<f32>, stretch: vec4<f32>, wave: vec4<f32>) -> vec3<f32> {
  return orb_point(normalize(unit), shape, stretch, wave);
}`;

const NORMAL = /* wgsl */ `fn orb_normal(unit: vec3<f32>, shape: vec4<f32>, stretch: vec4<f32>, wave: vec4<f32>) -> vec3<f32> {
  let u = normalize(unit);
  let t1 = normalize(cross(u, select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(u.y) > 0.9)));
  let t2 = cross(u, t1);
  let p0 = orb_point(u, shape, stretch, wave);
  let a = orb_point(normalize(u + t1 * 0.01), shape, stretch, wave) - p0;
  let b = orb_point(normalize(u + t2 * 0.01), shape, stretch, wave) - p0;
  let n = normalize(cross(a, b));
  return select(-n, n, dot(n, u) > 0.0);
}`;

const FRAGMENT = /* wgsl */ `fn orb_fragment(scene: texture_2d<f32>, sceneDepth: texture_depth_2d, skyMap: texture_2d<f32>, shadowMap: texture_depth_2d_array, smp: sampler,
    p: vec3<f32>, normal: vec3<f32>, unit: vec3<f32>, shape: vec4<f32>, wave: vec4<f32>, moved: vec4<f32>, pixel: vec4<f32>) -> mat4x4<f32> {
  // Behind something solid of the opaque picture: hidden.
  let opaque = textureLoad(sceneDepth, scene_texel(pixel.xy), 0);
  if (opaque > pixel.z) { discard; }
  let eye = frame_eye().xyz;
  let dist = length(eye - p);
  let V = (eye - p) / dist;
  let noise = interleaved_noise(pixel.xy, frame_grid().w);
  // Small ripples that run over it, more while it is fed.
  let u = normalize(unit);
  let t = wave.x;
  let chop = vec3f(sin(dot(u, vec3f(23.0, -17.0, 19.0)) + t * 11.0), sin(dot(u, vec3f(-21.0, 25.0, 15.0)) - t * 9.0), sin(dot(u, vec3f(18.0, 14.0, -26.0)) + t * 10.0));
  var N = normalize(normalize(normal) + chop * (0.02 + 0.08 * wave.y));
  if (dot(N, V) < 0.02) { N = normalize(N + V * (0.02 - dot(N, V))); }
  let sun = frame_sun().xyz;
  let E = frame_sunLight().rgb;
  let sky = frame_ambient(vec3f(0.0, 1.0, 0.0));
  let cosi = clamp(dot(N, V), 0.0, 1.0);
  let F = fresnel_water(cosi);
  let c = shape.xyz;
  let r = shape.w;

  // Through the ball: bent in, across, bent out. Past the critical angle the ray stays inside and leaves further on.
  let T1 = refract(-V, N, 1.0 / WATER_IOR);
  let chord = max(-2.0 * dot(T1, p - c), 0.0);
  let q = p + T1 * chord;
  let inward = normalize(c - q);
  var T2 = refract(T1, inward, WATER_IOR);
  if (dot(T2, T2) < 1e-4) { T2 = reflect(T1, inward); }
  // What lies that way, as far off as the picture behind this pixel: looked up in the opaque picture where it shows it.
  let view = frame_view();
  let uv = pixel.xy / view.xy;
  let behind = world_position(frame_invViewProj(), uv, max(opaque, 1e-7));
  let far = clamp(length(behind - q), 0.3, 400.0);
  let b = q + T2 * far;
  let clip = frame_viewProj() * vec4f(b, 1.0);
  let there = screen_position(frame_viewProj(), b);
  let reach = scene_reach(uv, there.xy);
  var known = (1.0 - smoothstep(1.0, 1.4, reach.z)) * step(0.0, clip.w);
  // A place of the picture in front of the orb is not what lies behind it.
  let rz = textureLoad(sceneDepth, scene_texel(reach.xy * view.xy), 0);
  known *= 1.0 - step(pixel.z, rz);
  let seen = textureSampleLevel(scene, smp, scene_uv(reach.xy), 0.0).rgb;
  let low = sky * 0.18 * frame_scatter().rgb;
  let skyward = sky_reflection(skyMap, smp, normalize(vec3f(T2.x, max(T2.y, 0.02), T2.z)), 0.0);
  let bg = mix(mix(low, skyward, smoothstep(-0.12, 0.06, T2.y)), seen, known);

  // The water on the way: absorbed and scattered as in the sea, more when it is stirred up.
  let absorb = frame_water().rgb;
  let scatter = frame_water().w * (1.0 + 6.0 * wave.y);
  let sigma = absorb + vec3f(scatter);
  let trans = exp(-sigma * chord);
  let vis = shadow_sun(shadowMap, frame_shadow0(), frame_shadow1(), frame_shadow().xy, p, N, noise) * frame_cloud(p);
  let source = (E * vis * max(sun.y, 0.0) * 0.07 + sky * 0.08) * mix(frame_scatter().rgb, vec3f(0.9), 0.5 * wave.y);
  let volume = scatter * source * (1.0 - trans) / sigma;
  // The sun seen through it: a bright spot on the far side, as a ball lens focusses it.
  let focus = E * vis * ggx(max(dot(T2, sun), 0.0), 0.05) * 0.004 * trans;
  let body = bg * trans + volume + focus;

  // Its face: the sky, low down the sea around, and the sun.
  let R = reflect(-V, N);
  let mirror = mix(low * 0.6, sky_reflection(skyMap, smp, normalize(vec3f(R.x, max(R.y, 0.02), R.z)), 0.0), smoothstep(-0.15, 0.08, R.y));
  let H = normalize(V + sun);
  let nl = max(dot(N, sun), 0.0);
  let a = 0.015 + 0.03 * wave.y;
  let k = 0.5 * a;
  let fit = 0.25 / ((nl * (1.0 - k) + k) * (cosi * (1.0 - k) + k));
  let glint = min(E * vis * nl * ggx(max(dot(N, H), 0.0), a) * fit * fresnel_water(max(dot(V, H), 0.0)), vec3f(4.0e3));
  var col = body * (1.0 - F) + mirror * F + glint;
  col = sky_hazed(skyMap, smp, col, dist, V);
  return mat4x4f(vec4f(col, 1.0), vec4f(moved.xyz, 1.0), vec4f(0.0), vec4f(0.0));
}`;

interface Slot { mesh: Mesh; shape: Vector4; stretch: Vector4; wave: Vector4; moved: Vector4 }

export class OrbLook {
  private readonly slots: Slot[] = [];

  constructor(view: View) {
    // About 10 000 points: a round outline even for an orb of metres right in front of the eyes.
    const geometry = mergeVertices(new IcosahedronGeometry(1, 5).deleteAttribute('normal').deleteAttribute('uv'));
    const libs = [...view.surfaces.base, LIBRARY];
    const { frame } = view;
    const input = view.surfaces.seeThrough;
    for (let i = 0; i < MAX_ORBS; i++) {
      const shape = new Vector4(0, -100, 0, 0.1), stretch = new Vector4(0, 1, 0, 0), wave = new Vector4(0, 0, 7.31 * (i + 1), 0), moved = new Vector4();
      const at = { unit: attribute('position', 'vec3'), shape: uniform(shape), stretch: uniform(stretch), wave: uniform(wave) };
      const position = varying(shader(VERTEX, libs)({ frame, ...at }), 'vOrb') as never;
      const normal = varying(shader(NORMAL, libs)({ frame, ...at }), 'vOrbNormal');
      const out = shader(FRAGMENT, libs)({
        frame, ...input, p: position, normal, unit: varying(at.unit, 'vOrbUnit'), shape: at.shape, wave: at.wave, moved: uniform(moved), pixel: fragCoord,
      }) as unknown as { element(i: number): never };
      const m = new NodeMaterial();
      m.name = 'orb';
      m.vertexNode = cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(position, 1)) as never;
      m.fragmentNode = outputStruct(out.element(0), out.element(1)) as never;
      m.side = FrontSide;
      const mesh = new Mesh(geometry, m);
      mesh.frustumCulled = false;
      mesh.visible = false;
      view.sea.add(mesh);
      this.slots.push({ mesh, shape, stretch, wave, moved });
    }
  }

  /** Every frame, from the controls; `time` in seconds, for the ripples. */
  show(poses: readonly OrbPose[], time: number): void {
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      const pose = poses[i];
      slot.mesh.visible = pose?.visible ?? false;
      if (!pose?.visible) continue;
      const { centre: c, axis: a, moved: m } = pose;
      slot.shape.set(c.x, c.y, c.z, pose.radius);
      slot.stretch.set(a.x, a.y, a.z, pose.stretch);
      slot.wave.set(time, pose.churn, slot.wave.z, 0);
      slot.moved.set(m.x, m.y, m.z, 0);
    }
  }
}
