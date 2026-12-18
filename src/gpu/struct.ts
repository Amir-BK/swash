/**
 * Uniform structs with a single source of truth: declare the fields once in
 * TypeScript, get the matching WGSL struct plus a typed writer with correct
 * uniform address space offsets.
 */
export type FieldType = 'f32' | 'i32' | 'u32' | 'vec2f' | 'vec3f' | 'vec4f' | 'vec4u' | 'mat4x4f' | `array<vec4f,${number}>`;
export type Fields = Record<string, FieldType>;
type Value = number | ArrayLike<number> | { toArray(): number[] } | { elements: ArrayLike<number> } | { x: number; y: number; z: number };

const BASE: Record<string, [align: number, size: number]> = {
  f32: [4, 4], i32: [4, 4], u32: [4, 4], vec2f: [8, 8], vec3f: [16, 12], vec4f: [16, 16], vec4u: [16, 16], mat4x4f: [16, 64],
};

function layoutOf(t: FieldType): [number, number] {
  const arr = /^array<vec4f,(\d+)>$/.exec(t);
  if (arr) return [16, 16 * Number(arr[1])];
  return BASE[t];
}

export class UniformStruct<F extends Fields> {
  readonly wgsl: string;
  readonly size: number;
  readonly buffer: GPUBuffer;
  private readonly f32: Float32Array<ArrayBuffer>;
  private readonly i32: Int32Array<ArrayBuffer>;
  private readonly u32: Uint32Array<ArrayBuffer>;
  private readonly offsets = new Map<string, { offset: number; type: FieldType }>();
  private dirty = true;

  constructor(private readonly device: GPUDevice, readonly name: string, fields: F) {
    let o = 0;
    const lines: string[] = [];
    for (const [key, type] of Object.entries(fields) as [string, FieldType][]) {
      const [align, size] = layoutOf(type);
      o = Math.ceil(o / align) * align;
      this.offsets.set(key, { offset: o, type });
      lines.push(`  ${key}: ${type.startsWith('array') ? type.replace(',', ', ') : type},`);
      o += size;
    }
    this.size = Math.max(16, Math.ceil(o / 16) * 16);
    this.wgsl = `struct ${name} {\n${lines.join('\n')}\n}\n`;
    const ab = new ArrayBuffer(this.size);
    this.f32 = new Float32Array(ab);
    this.i32 = new Int32Array(ab);
    this.u32 = new Uint32Array(ab);
    this.buffer = device.createBuffer({ label: name, size: this.size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  set(values: Partial<Record<keyof F, Value>>): this {
    for (const key in values) {
      const f = this.offsets.get(key);
      if (!f) throw new Error(`${this.name}: unknown uniform "${key}"`);
      const v = values[key] as Value;
      const at = f.offset >> 2;
      if (typeof v === 'number') {
        if (f.type === 'u32') this.u32[at] = v;
        else if (f.type === 'i32') this.i32[at] = v;
        else this.f32[at] = v;
        continue;
      }
      const a: ArrayLike<number> = 'elements' in v ? v.elements : 'toArray' in v ? v.toArray() : 'x' in v ? [v.x, v.y, v.z] : v;
      (f.type === 'vec4u' ? this.u32 : this.f32).set(a as never, at);
    }
    this.dirty = true;
    return this;
  }

  /** Uploads pending changes. Values are visible to everything submitted afterwards. */
  flush(): this {
    if (this.dirty) {
      this.device.queue.writeBuffer(this.buffer, 0, this.f32);
      this.dirty = false;
    }
    return this;
  }
}
