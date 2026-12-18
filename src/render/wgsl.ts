/**
 * Bridges WGSL libraries into three.js. `library()` turns a chunk of plain WGSL
 * (any number of functions, structs and constants) into an include that is
 * emitted once per shader; `shader()` declares the function that TSL calls.
 */
import { Node } from 'three/webgpu';
import { nodeObject, wgsl, wgslFn } from 'three/tsl';
import { Frame } from './Frame.ts';

const cache = new Map<string, unknown>();

export function library(code: string): never {
  let node = cache.get(code);
  if (!node) cache.set(code, (node = wgsl(code)));
  return node as never;
}

/**
 * Wraps a WGSL function for TSL. Arguments are passed by name; `frame` is special:
 * it is not a parameter of the function but makes the frame globals available to it.
 */
export function shader(code: string, includes: string[] = []): (args: Record<string, unknown> & { frame: Frame }) => never {
  const fn = wgslFn(code.replace('(', '(frame_: vec4<f32>, '), [library(Frame.wgsl), ...includes.map(library)] as never) as unknown as (args: object) => never;
  return ({ frame, ...args }) => fn({ frame_: frame.node.element(0 as never), ...args });
}

/** The raw @builtin(position) of the fragment: xy in pixels, z = depth, w = 1 / clip w. */
class FragCoordNode extends Node {
  constructor() { super('vec4'); }
  override generate(builder: never): string {
    (builder as { getFragCoord(): string }).getFragCoord();
    return 'fragCoord';
  }
}
export const fragCoord = nodeObject(new FragCoordNode() as never) as never;

/** Splits one function out of a WGSL file so it can be called from TSL; the rest becomes its library. */
export function split(code: string, name: string): { fn: string; rest: string } {
  const start = code.indexOf(`fn ${name}(`);
  if (start < 0) throw new Error(`WGSL function ${name} not found`);
  let depth = 0;
  let i = code.indexOf('{', start);
  for (; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}' && --depth === 0) break;
  }
  return { fn: code.slice(start, i + 1), rest: code.slice(0, start) + code.slice(i + 1) };
}
