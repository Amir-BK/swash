/** Sky on the far plane, drawn last so that only uncovered pixels pay for it. */
import { LessEqualDepth, Mesh, PlaneGeometry, type Node } from 'three/webgpu';
import { attribute } from 'three/tsl';
import { fragCoord, result, shader, type Tsl } from './bridge.ts';
import { LabSurface, surfaceMaterial } from './surface.ts';

export function createSky(lit: Node[]): Mesh {
  const place = shader(/* wgsl */`
fn lab_sky_vertex(corner: vec2f) -> SkyVertex {
  var o: SkyVertex;
  o.clip = vec4f(corner * 2.0, 0.0, 1.0); // reversed depth: 0 is infinitely far away
  return o;
}`, [result('SkyVertex', { clip: 'vec4' })]);
  const shade = shader(/* wgsl */`
fn lab_sky_fragment(px: vec4f) -> LabSurface {
  let f = F.value[0];
  let ndc = (px.xy * f.invSize * 2.0 - 1.0) * vec2f(1.0, -1.0);
  let p = f.invViewProj * vec4f(ndc, 0.001, 1.0);
  let dir = normalize(p.xyz / p.w - f.eye);
  var o: LabSurface;
  o.colour = vec4f(lab_sky(dir) + 900.0 * smoothstep(0.99996, 0.99998, dot(dir, f.sun)), 1.0);
  // A point at infinity (w = 0) moves with the rotation of the camera only.
  o.motion = lab_motion((f.stableViewProj * vec4f(dir, 0.0)).xyw, (f.previousViewProj * vec4f(dir, 0.0)).xyw);
  return o;
}`, [LabSurface, lit]);
  const m = surfaceMaterial({
    name: 'sky', varyings: {},
    vertex: () => place({ corner: (attribute('position', 'vec3') as Tsl).xy }),
    fragment: () => shade({ px: fragCoord }),
  });
  m.depthWrite = false;
  m.depthFunc = LessEqualDepth; // write it as for standard depth, three.js mirrors it when depth is reversed
  const sky = new Mesh(new PlaneGeometry(1, 1), m);
  sky.frustumCulled = false;
  sky.renderOrder = 1;
  return sky;
}
