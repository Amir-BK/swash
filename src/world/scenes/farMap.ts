/** SCENE_MAP for a scene's WGSL (types.ts): xy centre, z size in metres, w 1 where there is a far map. */
export function farMapWgsl(map?: { centre: [number, number]; size: number }): string {
  const f = (x: number): string => (Number.isInteger(x) ? `${x}.0` : `${x}`);
  return map
    ? `const SCENE_MAP = vec4f(${f(map.centre[0])}, ${f(map.centre[1])}, ${f(map.size)}, 1.0);`
    : 'const SCENE_MAP = vec4f(0.0, 0.0, 1.0, 0.0);';
}
