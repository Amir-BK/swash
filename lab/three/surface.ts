/**
 * The one pattern for big materials: a vertex and a fragment function written in WGSL that agree on a set
 * of varyings. The fragment function returns `LabSurface`, which fills the two colour targets of the scene.
 */
import { NodeMaterial, type Node } from 'three/webgpu';
import { Fn, outputStruct, varyingProperty } from 'three/tsl';
import { result, type Tsl } from './bridge.ts';

/** What every fragment function returns: radiance (a = 1 except where stated) and motion in NDC. */
export const LabSurface: Node = result('LabSurface', { colour: 'vec4', motion: 'vec2' });

export interface SurfaceOptions {
  name: string;
  /** Members of the vertex result that are interpolated, besides `clip`. */
  varyings: Record<string, string>;
  vertex: () => Tsl;
  /** Receives the varyings, returns a LabSurface. Leave it out for depth-only materials. */
  fragment?: (varyings: Record<string, Tsl>) => Tsl;
}

export function surfaceMaterial({ name, varyings, vertex, fragment }: SurfaceOptions): NodeMaterial {
  const v: Record<string, Tsl> = {};
  for (const [key, type] of Object.entries(varyings)) v[key] = varyingProperty(type as never, `v_${key}`);
  const material = new NodeMaterial();
  material.name = name;
  material.vertexNode = Fn(() => {
    const out = vertex().toVar();
    if (fragment) for (const key in v) v[key].assign(out.get(key));
    return out.get('clip');
  })() as never;
  if (fragment) {
    const out = fragment(v).toVar();
    material.fragmentNode = outputStruct(out.get('colour'), out.get('motion')) as never;
  }
  return material;
}
