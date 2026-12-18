/**
 * Octahedral impostors of the plants, baked once at load on the GPU from the level before them: per plant
 * IMP_N x IMP_N views over the upper hemisphere into one layer of two atlas arrays (impostor.wgsl). Far off Flora
 * draws a plant as one quad that blends the three nearest views, lit like the plant itself, and casts its shadow
 * the same way: a few hundred far trees then cost a few thousand triangles instead of a million.
 *
 * Baked at twice the size and filtered down, then mipmapped with coverage-weighted averages (premultiplied); the empty
 * texels round every view are then filled from the coarser levels (push-pull), so filtering at the rim and in the
 * mips never pulls in black or noise (8 bits divided by a small coverage). Colour, normal and depth are thus plain
 * values that may be sampled anywhere, coverage the separate alpha. About 12 MB of memory per plant.
 */
import impostorCode from './impostor.wgsl?raw';
import plantCode from './plant.wgsl?raw';
import { compileModule } from '../../gpu/kernel.ts';

/** Views per side of the grid and texels per view: must match IMP_N and IMP_FRAME in impostor.wgsl. */
export const IMPOSTOR_VIEWS = 8;
export const IMPOSTOR_FRAME = 128;
/** Mip levels of the atlas: down to views of one texel, which the filling of the empty texels starts from. */
const MIPS = 8;
/** Supersampling of the bake. */
const OVER = 2;
/** Room round the plant's sphere in a view, against filtering in from the neighbours. */
export const IMPOSTOR_MARGIN = 1.06;

export interface ImpostorSource {
  /** One per plant: its index in the species table, map layer, centre, the index ranges of the level to bake and the radius of its views. */
  plants: { species: number; layer: number; centre: number[]; bark: { first: number; count: number }; leaf: { first: number; count: number }; radius: number }[];
  vertices: GPUBuffer;
  table: GPUBuffer;
  indices: GPUBuffer;
  leafMaps: GPUTexture;
  barkMaps: GPUTexture;
}

export class Impostors {
  /** rgb albedo times tint, a coverage. */
  readonly albedo: GPUTexture;
  /** rgb normal in the view (0..1, unnormalised: shorter where it was filtered over leaves that disagree), a depth. */
  readonly data: GPUTexture;
  /** Leaf 1, bark 0. */
  readonly leaf: GPUTexture;

  constructor(device: GPUDevice, src: ImpostorSource) {
    const n = src.plants.length;
    const size = IMPOSTOR_VIEWS * IMPOSTOR_FRAME;
    const formats: GPUTextureFormat[] = ['rgba8unorm-srgb', 'rgba8unorm', 'r8unorm'];
    const atlas = formats.map((format, i) => device.createTexture({
      label: `flora.impostor.${['albedo', 'data', 'leaf'][i]}`, format, size: [size, size, n], mipLevelCount: MIPS,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST,
    }));
    [this.albedo, this.data, this.leaf] = atlas;

    const big = size * OVER;
    const bakeMaps = formats.map((format) => device.createTexture({ label: 'flora.impostor.bake', format, size: [big, big], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT }));
    const bakeDepth = device.createTexture({ label: 'flora.impostor.bake.depth', format: 'depth32float', size: [big, big], usage: GPUTextureUsage.RENDER_ATTACHMENT });
    // One layer's mip chain, where the filled levels are drawn before they are copied back.
    const fillMaps = formats.map((format) => device.createTexture({
      label: 'flora.impostor.fill', format, size: [size, size], mipLevelCount: MIPS, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    }));

    const bakeCode = `${plantCode}${impostorCode}
struct Bake { centre: vec4f, species: vec4f }
@group(0) @binding(0) var<uniform> B: Bake;
@group(0) @binding(1) var<storage, read> verts: array<vec2<u32>>;
@group(0) @binding(2) var<storage, read> species: array<vec4f>;
@group(0) @binding(3) var leafMaps: texture_2d_array<f32>;
@group(0) @binding(4) var barkMaps: texture_2d_array<f32>;
@group(0) @binding(5) var clampSmp: sampler;
@group(0) @binding(6) var repeatSmp: sampler;
struct V { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) n: vec3f, @location(2) tint: vec3f }
struct Out { @location(0) albedo: vec4f, @location(1) data: vec4f, @location(2) leaf: f32 }
fn place(vi: u32, frame: u32, leaf: f32) -> V {
  let sp = u32(B.species.x) * 4u;
  let v = flora_vertex(verts[vi * 3u], verts[vi * 3u + 1u], verts[vi * 3u + 2u], species[sp], species[sp + 1u], species[sp + 2u], species[sp + 3u],
    vec4f(0.0, 0.0, 0.0, 1.0), vec4f(0.0, 0.0, 0.0, 1.0), vec4f(B.species.x, 0.0, 0.0, 1.0), vec4f(0.0), 0.0, leaf);
  let m = imp_basis(imp_dir(imp_cell(frame)));
  let x = v.p - B.centre.xyz;
  let r = B.centre.w;
  var o: V;
  o.pos = vec4f(dot(x, m[0]) / r, dot(x, m[1]) / r, (r - dot(x, m[2])) / (2.0 * r), 1.0);
  o.uv = v.uv;
  o.n = vec3f(dot(v.normal, m[0]), dot(v.normal, m[1]), dot(v.normal, m[2]));
  o.tint = v.tint;
  return o;
}
@vertex fn vs_bark(@builtin(vertex_index) vi: u32, @builtin(instance_index) frame: u32) -> V { return place(vi, frame, 0.0); }
@vertex fn vs_leaf(@builtin(vertex_index) vi: u32, @builtin(instance_index) frame: u32) -> V { return place(vi, frame, 1.0); }
/** The normal turned towards the eye of the view, 0..1. */
fn facing(n: vec3f) -> vec3f { let m = normalize(n); return select(-m, m, m.z >= 0.0) * 0.5 + 0.5; }
@fragment fn fs_bark(i: V) -> Out {
  let c = textureSample(barkMaps, repeatSmp, i.uv, i32(B.species.y)).rgb * i.tint;
  return Out(vec4f(c, 1.0), vec4f(facing(i.n), i.pos.z), 0.0);
}
@fragment fn fs_leaf(i: V) -> Out {
  let t = textureSample(leafMaps, clampSmp, i.uv, i32(B.species.y));
  if (t.a < 0.5) { discard; }
  return Out(vec4f(t.rgb * i.tint, 1.0), vec4f(facing(i.n), i.pos.z), 1.0);
}`;
    const module = compileModule(device, 'flora.impostor.bake', bakeCode);
    const layout = device.createBindGroupLayout({
      label: 'flora.impostor.bake', entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    });
    const pipeLayout = device.createPipelineLayout({ label: 'flora.impostor.bake', bindGroupLayouts: [layout] });
    const targets: GPUColorTargetState[] = formats.map((format) => ({ format }));
    const depthStencil: GPUDepthStencilState = { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' };
    const pipeline = (part: 'bark' | 'leaf') => device.createRenderPipeline({
      label: `flora.impostor.bake.${part}`, layout: pipeLayout,
      vertex: { module, entryPoint: `vs_${part}` }, fragment: { module, entryPoint: `fs_${part}`, targets },
      primitive: { topology: 'triangle-list', cullMode: part === 'bark' ? 'back' : 'none' }, depthStencil,
    });
    const bark = pipeline('bark');
    const leaf = pipeline('leaf');
    const sampler = (mode: GPUAddressMode) => device.createSampler({ addressModeU: mode, addressModeV: mode, magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 4 });
    const clampSmp = sampler('clamp-to-edge');
    const repeatSmp = sampler('repeat');

    // Filtering down by two: premultiplied values (the bake writes coverage 1 or 0) are plain averages. Filling: what
    // a texel does not cover is taken from the coarser level (already filled), as an opaque layer behind it.
    const downCode = `
@group(0) @binding(0) var srcA: texture_2d<f32>;
@group(0) @binding(1) var srcB: texture_2d<f32>;
@group(0) @binding(2) var srcC: texture_2d<f32>;
struct Out { @location(0) albedo: vec4f, @location(1) data: vec4f, @location(2) leaf: f32 }
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> Out {
  let at = vec2i(pos.xy) * 2;
  var o: Out;
  for (var k = 0; k < 4; k++) {
    let q = at + vec2i(k & 1, k >> 1);
    o.albedo += textureLoad(srcA, q, 0) * 0.25;
    o.data += textureLoad(srcB, q, 0) * 0.25;
    o.leaf += textureLoad(srcC, q, 0).r * 0.25;
  }
  return o;
}
@group(0) @binding(3) var coarseA: texture_2d<f32>;
@group(0) @binding(4) var coarseB: texture_2d<f32>;
@group(0) @binding(5) var coarseC: texture_2d<f32>;
@group(0) @binding(6) var smp: sampler;
fn behind(pos: vec4f, premultiplied: bool) -> Out {
  let a = textureLoad(srcA, vec2i(pos.xy), 0);
  let uv = pos.xy / vec2f(textureDimensions(srcA));
  var ca = textureSampleLevel(coarseA, smp, uv, 0.0);
  var cb = textureSampleLevel(coarseB, smp, uv, 0.0);
  var cc = textureSampleLevel(coarseC, smp, uv, 0.0).r;
  if (premultiplied) {
    let k = 1.0 / max(ca.a, 1e-3);
    ca = vec4f(ca.rgb * k, ca.a);
    cb *= k;
    cc *= k;
  }
  let open = 1.0 - a.a;
  return Out(vec4f(a.rgb + ca.rgb * open, a.a), textureLoad(srcB, vec2i(pos.xy), 0) + cb * open, textureLoad(srcC, vec2i(pos.xy), 0).r + cc * open);
}
@fragment fn fs_fill(@builtin(position) pos: vec4f) -> Out { return behind(pos, false); }
@fragment fn fs_fillLast(@builtin(position) pos: vec4f) -> Out { return behind(pos, true); }`;
    const downModule = compileModule(device, 'flora.impostor.down', downCode);
    const fullscreen = (entryPoint: string) => device.createRenderPipeline({
      label: `flora.impostor.${entryPoint}`, layout: 'auto',
      vertex: { module: downModule, entryPoint: 'vs' }, fragment: { module: downModule, entryPoint, targets },
      primitive: { topology: 'triangle-list' },
    });
    const down = fullscreen('fs');
    const fillNext = fullscreen('fs_fill');
    const fillLast = fullscreen('fs_fillLast');
    const fillSmp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });

    const encoder = device.createCommandEncoder({ label: 'flora.impostor.bake' });
    const uniforms: GPUBuffer[] = [];
    const layerView = (t: GPUTexture, layer: number, mip: number) => t.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1, baseMipLevel: mip, mipLevelCount: 1 });
    const draw = (pipe: GPURenderPipeline, inputs: GPUBindingResource[], outputs: GPUTextureView[]) => {
      const group = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: inputs.map((resource, binding) => ({ binding, resource })) });
      const pass = encoder.beginRenderPass({
        label: pipe.label, colorAttachments: outputs.map((view) => ({ view, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] })),
      });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    };
    src.plants.forEach((p, layer) => {
      const uniform = device.createBuffer({ label: 'flora.impostor.bake', size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      uniforms.push(uniform);
      device.queue.writeBuffer(uniform, 0, new Float32Array([...p.centre, p.radius, p.species, p.layer, 0, 0]));
      const group = device.createBindGroup({
        label: 'flora.impostor.bake', layout, entries: [
          { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: { buffer: src.vertices } }, { binding: 2, resource: { buffer: src.table } },
          { binding: 3, resource: src.leafMaps.createView({ dimension: '2d-array' }) }, { binding: 4, resource: src.barkMaps.createView({ dimension: '2d-array' }) },
          { binding: 5, resource: clampSmp }, { binding: 6, resource: repeatSmp },
        ],
      });
      const pass = encoder.beginRenderPass({
        label: 'flora.impostor.bake', colorAttachments: bakeMaps.map((t) => ({ view: t.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] })),
        depthStencilAttachment: { view: bakeDepth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
      });
      pass.setBindGroup(0, group);
      pass.setIndexBuffer(src.indices, 'uint32');
      const side = IMPOSTOR_FRAME * OVER;
      for (let f = 0; f < IMPOSTOR_VIEWS * IMPOSTOR_VIEWS; f++) {
        pass.setViewport((f % IMPOSTOR_VIEWS) * side, Math.floor(f / IMPOSTOR_VIEWS) * side, side, side, 0, 1);
        for (const [pipe, range] of [[bark, p.bark], [leaf, p.leaf]] as const) {
          if (!range.count) continue;
          pass.setPipeline(pipe);
          pass.drawIndexed(range.count, 1, range.first, 0, f);
        }
      }
      pass.end();
      draw(down, bakeMaps.map((t) => t.createView()), atlas.map((t) => layerView(t, layer, 0)));
      for (let mip = 1; mip < MIPS; mip++) draw(down, atlas.map((t) => layerView(t, layer, mip - 1)), atlas.map((t) => layerView(t, layer, mip)));
      for (let mip = MIPS - 2; mip >= 0; mip--) {
        draw(mip === MIPS - 2 ? fillLast : fillNext,
          [...atlas.map((t) => layerView(t, layer, mip)), ...atlas.map((t) => layerView(t, layer, mip + 1)), fillSmp],
          fillMaps.map((t) => t.createView({ baseMipLevel: mip, mipLevelCount: 1 })));
        const side = size >> mip;
        fillMaps.forEach((from, i) => encoder.copyTextureToTexture({ texture: from, mipLevel: mip }, { texture: atlas[i], mipLevel: mip, origin: [0, 0, layer] }, [side, side, 1]));
      }
    });
    device.queue.submit([encoder.finish()]);
    void device.queue.onSubmittedWorkDone().then(() => {
      for (const t of [...uniforms, ...bakeMaps, bakeDepth, ...fillMaps]) t.destroy();
    });
  }

  destroy(): void {
    this.albedo.destroy();
    this.data.destroy();
    this.leaf.destroy();
  }
}
