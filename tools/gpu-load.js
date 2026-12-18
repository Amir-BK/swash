/**
 * Init script for tools/shot.mjs (--init tools/gpu-load.js): records what a page asks of the GPU while it loads.
 *
 *   node tools/shot.mjs --url "/?quality=medium&scene=lagoon" --init tools/gpu-load.js --eval "gpuLoad.report()"
 *
 * Memory: bytes of every buffer and texture alive and at most (a texture counts its mips and layers; block
 * formats by their blocks). Submits: GPU time of each queue.submit, from the moment it was handed over (or the
 * end of the one before) to its onSubmittedWorkDone, with the code that submitted it. Long submits are what a
 * slow GPU turns into a driver timeout (Windows resets the GPU after 2 s of one piece of work, TDR).
 * Pipelines: how many were created synchronously and how many asynchronously, and the size of the WGSL.
 */
(() => {
  if (!('gpu' in navigator)) return;
  const BYTES = {
    r8unorm: 1, r8snorm: 1, r8uint: 1, r8sint: 1, rg8unorm: 2, r16float: 2, r16uint: 2, r16sint: 2, r16unorm: 2,
    rgba8unorm: 4, 'rgba8unorm-srgb': 4, bgra8unorm: 4, 'bgra8unorm-srgb': 4, rgba8snorm: 4, rgba8uint: 4, rg16float: 4, r32float: 4, r32uint: 4, r32sint: 4,
    rg11b10ufloat: 4, rgb10a2unorm: 4, rgb9e5ufloat: 4, rg32float: 8, rg32uint: 8, rgba16float: 8, rgba16uint: 8, rgba16unorm: 8, rgba32float: 16, rgba32uint: 16, rgba32sint: 16,
    depth16unorm: 2, depth24plus: 4, 'depth24plus-stencil8': 4, depth32float: 4, 'depth32float-stencil8': 8, stencil8: 1,
  };
  const texelBytes = (format) => BYTES[format] ?? (/^(bc[1-7]|etc2|eac|astc)/.test(format) ? (/^bc[14]|etc2-rgb8|eac-r11/.test(format) ? 0.5 : 1) : 4);
  const sizeOf = (d) => {
    const s = d.size;
    const [w, h, l] = Array.isArray(s) ? [s[0], s[1] ?? 1, s[2] ?? 1] : [s.width, s.height ?? 1, s.depthOrArrayLayers ?? 1];
    let bytes = 0;
    for (let m = 0; m < (d.mipLevelCount ?? 1); m++) {
      const mw = Math.max(1, w >> m), mh = Math.max(1, h >> m), ml = d.dimension === '3d' ? Math.max(1, l >> m) : l;
      bytes += mw * mh * ml * texelBytes(d.format);
    }
    return bytes * (d.sampleCount ?? 1);
  };
  const where = () => {
    const lines = (new Error().stack ?? '').split('\n').slice(3);
    const own = lines.find((l) => /\/src\//.test(l) && !/three/.test(l)) ?? lines[0] ?? '';
    return own.replace(/^\s*at\s*/, '').replace(/https?:\/\/[^/]+\//, '').replace(/\?[^:]*/, '');
  };
  const state = { alive: 0, peak: 0, buffers: 0, textures: 0, big: [], submits: [], sync: 0, async: 0, wgsl: 0, modules: 0, t0: performance.now(), lastDone: 0, errors: [] };
  const track = (obj, bytes, label, kind) => {
    state.alive += bytes;
    state.peak = Math.max(state.peak, state.alive);
    if (bytes >= 8 * 2 ** 20) state.big.push({ kind, label, mb: +(bytes / 2 ** 20).toFixed(1) });
    let gone = false;
    const destroy = obj.destroy.bind(obj);
    obj.destroy = () => { if (!gone) { gone = true; state.alive -= bytes; } destroy(); };
    return obj;
  };
  const D = GPUDevice.prototype;
  const createBuffer = D.createBuffer, createTexture = D.createTexture;
  D.createBuffer = function (d) { state.buffers++; return track(createBuffer.call(this, d), d.size, d.label ?? where(), 'buffer'); };
  D.createTexture = function (d) { state.textures++; return track(createTexture.call(this, d), sizeOf(d), d.label ?? where(), `texture ${d.format}`); };
  const createShaderModule = D.createShaderModule;
  const codeOf = new WeakMap();
  D.createShaderModule = function (d) { state.modules++; state.wgsl += d.code.length; const m = createShaderModule.call(this, d); codeOf.set(m, d.code); return m; };
  // The pipelines as asked for, so that compileTimes() can build each again, alone and timed.
  state.pipelines = [];
  let measuring = false;
  for (const name of ['createComputePipeline', 'createRenderPipeline', 'createComputePipelineAsync', 'createRenderPipelineAsync']) {
    const f = D[name];
    D[name] = function (d) {
      if (measuring) return f.call(this, d);
      if (name.endsWith('Async')) state.async++; else state.sync++;
      // three.js reuses its descriptor objects: keep a copy of what was asked for now.
      const copy = { ...d, compute: d.compute && { ...d.compute }, vertex: d.vertex && { ...d.vertex }, fragment: d.fragment && { ...d.fragment, targets: [...d.fragment.targets] } };
      state.pipelines.push({ kind: name.includes('Compute') ? 'compute' : 'render', sync: !name.endsWith('Async'), at: +(performance.now() - state.t0).toFixed(0), d: copy, from: d.label ?? where() });
      return f.call(this, d);
    };
  }
  const submit = GPUQueue.prototype.submit;
  GPUQueue.prototype.submit = function (buffers) {
    const at = performance.now();
    const entry = { at: +(at - state.t0).toFixed(1), from: where(), ms: 0 };
    state.submits.push(entry);
    submit.call(this, buffers);
    this.onSubmittedWorkDone().then(() => {
      const now = performance.now();
      entry.ms = +(now - Math.max(at, state.lastDone)).toFixed(2);
      state.lastDone = now;
    });
  };
  // When the page first asks for the GPU: what comes before is loading scripts.
  const requestAdapter = GPU.prototype.requestAdapter;
  GPU.prototype.requestAdapter = function (o) { state.adapterAt ??= +performance.now().toFixed(0); return requestAdapter.call(this, o); };
  // The moment the page says it runs (window.__ready), in ms since the navigation started.
  let ready = false;
  Object.defineProperty(window, '__ready', {
    configurable: true,
    get: () => ready,
    set: (v) => { if (v && !ready) state.readyAt = +performance.now().toFixed(0); ready = v; },
  });
  window.gpuLoad = {
    state,
    /**
     * Builds every recorded pipeline once more, one after the other, from fresh shader text (a comment defeats
     * the caches), and returns the slowest with their milliseconds: what the driver's compiler costs.
     */
    async compileTimes(device, top = 20, only = () => true) {
      const fresh = (stage, i) => stage && { ...stage, module: device.createShaderModule({ code: `${codeOf.get(stage.module)}\n// again ${i} ${Math.random()}` }) };
      const out = [];
      let i = 0;
      measuring = true;
      for (const p of state.pipelines.filter(only)) {
        const d = p.kind === 'compute' ? { ...p.d, compute: fresh(p.d.compute, i) } : { ...p.d, vertex: fresh(p.d.vertex, i), fragment: fresh(p.d.fragment, i) };
        const t = performance.now();
        const timeout = new Promise((_, no) => setTimeout(() => no(new Error('no answer within 20 s')), 20000));
        try { await Promise.race([p.kind === 'compute' ? device.createComputePipelineAsync(d) : device.createRenderPipelineAsync(d), timeout]); } catch (e) { out.push({ from: p.from, error: String(e.message).slice(0, 200) }); console.log(`[log] ${i} ${p.from}: ${e.message}`); continue; }
        if (i % 20 === 0) console.log(`[log] compiled ${i} of ${state.pipelines.length}`);
        const stage = p.kind === 'compute' ? p.d.compute : p.d.fragment ?? p.d.vertex;
        out.push({ from: p.from, kind: p.kind, ms: +(performance.now() - t).toFixed(1), kb: +((codeOf.get(stage.module)?.length ?? 0) / 1024).toFixed(0) });
        i++;
      }
      measuring = false;
      const total = out.reduce((s, o) => s + (o.ms ?? 0), 0);
      return { total: +total.toFixed(0), count: out.length, slowest: out.sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0)).slice(0, top) };
    },
    report(top = 12) {
      const s = state;
      const longest = [...s.submits].sort((a, b) => b.ms - a.ms).slice(0, top);
      const big = [...s.big].sort((a, b) => b.mb - a.mb).slice(0, top);
      return {
        readyMs: s.readyAt, adapterMs: s.adapterAt,
        syncCompiles: s.sync,
        memoryMB: { alive: +(s.alive / 2 ** 20).toFixed(0), peak: +(s.peak / 2 ** 20).toFixed(0) },
        objects: { buffers: s.buffers, textures: s.textures },
        pipelines: { sync: s.sync, async: s.async, modules: s.modules, wgslKB: +(s.wgsl / 1024).toFixed(0) },
        submits: s.submits.length, submitMsTotal: +s.submits.reduce((t, e) => t + e.ms, 0).toFixed(0),
        longest, big,
      };
    },
  };
})();
