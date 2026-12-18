/**
 * The border between raw WebGPU and three.js materials. One rule for every large shading function:
 * its parameters are the varyings, everything else (frame data, textures, samplers, libraries) is a
 * WGSL global that the function reads by name. The nodes that declare those globals go into `uses`.
 */
import { BufferNode, Matrix4, Node, type Object3D, type Texture, type WebGPURenderer } from 'three/webgpu';
import { nodeObject, renderGroup, samplerComparison, struct, uniform, uniformTexture, wgsl, wgslFn } from 'three/tsl';
import type { UniformStruct } from '../../src/gpu/struct.ts';
import { wrapTexture, type PingPong } from '../../src/gpu/textures.ts';

/** TSL graphs are dynamically typed in practice; one alias keeps the casts out of the recipes. */
export type Tsl = any;

const libraries = new Map<string, Node>();

/** Plain WGSL (structs, constants, functions). Emitted once per shader, however many functions use it. */
export function library(code: string): Node {
  let node = libraries.get(code);
  if (!node) libraries.set(code, (node = wgsl(code) as unknown as Node));
  return node;
}

/**
 * Turns WGSL into a TSL function. The FIRST declaration of `code` is the entry function; constants,
 * structs and helpers may follow it. Call the result with an object that names the parameters.
 */
export function shader(code: string, uses: (Node | Node[])[] = []): (args: Record<string, Tsl>) => Tsl {
  return wgslFn(code, uses.flat() as never) as never;
}

/**
 * `var<uniform> name`, read as `name.value[0].member`. three.js uploads the CPU copy of the struct once
 * per render() call and material, so `flush()` is only needed when compute kernels bind the same struct.
 */
export function block(name: string, data: UniformStruct<any>): Node[] {
  const cpu = (data as unknown as { f32: Float32Array }).f32;
  const node = new BufferNode(cpu, data.name, 1) as Tsl;
  return [library(data.wgsl), node.setName(name).setGroup(renderGroup)];
}

/**
 * `var name: texture_*` and, unless the texture is wrapped with filter 'nearest', `var name_sampler: sampler`.
 * Assign `.value` before a render() to follow a ping-pong pair: bind groups are cached, nothing recompiles.
 */
export function named(name: string, texture: Texture): Node & { value: Texture } {
  return (uniformTexture(texture) as Tsl).setName(name);
}

/** Like `named`, but `name_sampler` is a sampler_comparison. The depth texture must have a compareFunction. */
export function namedShadow(name: string, texture: Texture): (Node & { value: Texture })[] {
  const node = named(name, texture);
  return [node, samplerComparison(node as never) as never];
}

/** A raw ping-pong pair as two globals: `name` is the latest state, `nameBefore` the one before it. */
export class NamedPair {
  readonly now;
  readonly before;
  private readonly sides: [Texture, Texture];

  constructor(name: string, private readonly pair: PingPong, wrap: 'clamp' | 'repeat' = 'clamp') {
    this.sides = [wrapTexture(pair.a, { wrap }), wrapTexture(pair.b, { wrap })];
    this.now = named(name, this.sides[0]);
    this.before = named(`${name}Before`, this.sides[1]);
  }

  /**
   * Call once per frame, before the first render(). `before` must mean "one rendered frame ago", otherwise motion
   * vectors lie: pass false when the simulation stood still, and keep a copy if it takes several steps per frame.
   */
  follow(stepped = true): void {
    const i = this.pair.read === this.pair.a ? 0 : 1;
    this.now.value = this.sides[i];
    this.before.value = this.sides[stepped ? 1 - i : i];
  }
}

/** A WGSL struct that a shader() may return. Pass it in `uses` and read members with `.get(name)`. */
export const result = (name: string, members: Record<string, string>): Node => struct(members as never, name) as never;

/** The raw @builtin(position) of a fragment: xy in pixels, z = depth, w = 1 / clip.w. */
class FragCoordNode extends Node {
  constructor() { super('vec4'); }
  override generate(builder: any): string { builder.getFragCoord(); return 'fragCoord'; }
}
export const fragCoord: Tsl = nodeObject(new FragCoordNode() as never);

/** World matrix of the previous frame, for motion vectors. Call `rememberTransforms` once at the end of a frame. */
export const previousWorldMatrix: Tsl = (uniform(new Matrix4()) as Tsl).onObjectUpdate(({ object }: { object: Object3D }) => object.userData.previousWorld ?? object.matrixWorld);

/** The GPUTexture behind a texture that three.js owns. Exists after initRenderTarget() or the first render(). */
export const rawTexture = (renderer: WebGPURenderer, t: Texture): GPUTexture => (renderer.backend as unknown as { get(t: Texture): { texture: GPUTexture } }).get(t).texture;

export function rememberTransforms(root: Object3D): void {
  root.traverse((o) => { ((o.userData.previousWorld ??= new Matrix4()) as Matrix4).copy(o.matrixWorld); });
}
