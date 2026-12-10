// SmoothPlay WebGPU engine: motion-compensated frame interpolation.
//
// Per source frame: copy to GPU -> luma pyramid (4 levels) -> hierarchical
// block matching in both directions (8x8 blocks, quarter-pel at the finest
// level) -> vector-median smoothing + scene-change statistics.
// Per display frame: warp the two neighbouring source frames along the
// motion field to time t and blend, falling back to a plain blend where the
// match is poor (occlusions) and to the nearest frame on scene cuts.
(() => {
  "use strict";

  const LEVELS = 4;
  const BLOCK = 8;
  const SLOTS = 3;

  const WGSL_LUMA = /* wgsl */ `
struct LP { outSize: vec2<u32>, taps: u32, _p: u32 }
@group(0) @binding(0) var<uniform> P: LP;
@group(0) @binding(1) var frame: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var outL: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= P.outSize.x || id.y >= P.outSize.y) { return; }
  let inv = 1.0 / vec2<f32>(P.outSize);
  let n = P.taps;
  var acc = 0.0;
  for (var j = 0u; j < n; j++) {
    for (var i = 0u; i < n; i++) {
      let off = (vec2<f32>(f32(i), f32(j)) + 0.5) / f32(n);
      let c = textureSampleLevel(frame, samp, (vec2<f32>(id.xy) + off) * inv, 0.0).rgb;
      acc += dot(c, vec3<f32>(0.299, 0.587, 0.114));
    }
  }
  textureStore(outL, vec2<i32>(id.xy), vec4<f32>(acc / f32(n * n), 0.0, 0.0, 1.0));
}`;

  const WGSL_DOWN = /* wgsl */ `
@group(0) @binding(0) var inL: texture_2d<f32>;
@group(0) @binding(1) var outL: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let od = textureDimensions(outL);
  if (id.x >= od.x || id.y >= od.y) { return; }
  let m = vec2<i32>(textureDimensions(inL)) - vec2<i32>(1);
  let p = vec2<i32>(id.xy) * 2;
  let s = textureLoad(inL, min(p, m), 0).r + textureLoad(inL, min(p + vec2<i32>(1, 0), m), 0).r
        + textureLoad(inL, min(p + vec2<i32>(0, 1), m), 0).r + textureLoad(inL, min(p + vec2<i32>(1, 1), m), 0).r;
  textureStore(outL, vec2<i32>(id.xy), vec4<f32>(s * 0.25, 0.0, 0.0, 1.0));
}`;

  // Block matching. Field texel = one 8x8 block: (dx, dy, SAD/pixel, 1), with
  // src(p) ~= dst(p + d). Vectors are in pixels of the current pyramid level.
  // Coarsest level: full search, one 64-thread workgroup per block. The block
  // lives in workgroup memory and the (2r+1)^2 candidates are split between
  // the threads, then reduced. (One thread per block left the GPU mostly idle:
  // there are only ~135 blocks at this level.)
  const WGSL_ME_TOP = /* wgsl */ `
struct MP {
  dims: vec2<i32>, blocks: vec2<i32>,
  coarseBlocks: vec2<i32>, tempBlocks: vec2<i32>,
  hasCoarse: i32, hasTemporal: i32, radius: i32, refine: i32,
  subpel: i32, levelScale: i32, lambda: f32, tempScale: f32,
}
@group(0) @binding(0) var<uniform> P: MP;
@group(0) @binding(1) var srcL: texture_2d<f32>;
@group(0) @binding(2) var dstL: texture_2d<f32>;
@group(0) @binding(4) var temporal: texture_2d<f32>;
@group(0) @binding(5) var outF: texture_storage_2d<rgba16float, write>;

const B: i32 = 8;
var<workgroup> blk: array<f32, 64>;
var<workgroup> wc: array<f32, 64>;
var<workgroup> wi: array<i32, 64>;

fn sad(o: vec2<i32>, d: vec2<i32>) -> f32 {
  var s = 0.0;
  for (var y = 0; y < B; y++) {
    for (var x = 0; x < B; x++) {
      s += abs(blk[y * B + x] - textureLoad(dstL, clamp(o + vec2<i32>(x, y) + d, vec2<i32>(0), P.dims - vec2<i32>(1)), 0).r);
    }
  }
  return s / f32(B * B);
}

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let b = vec2<i32>(wg.xy);
  let o = b * B;
  let t = i32(li);
  blk[t] = textureLoad(srcL, clamp(o + vec2<i32>(t % B, t / B), vec2<i32>(0), P.dims - vec2<i32>(1)), 0).r;
  workgroupBarrier();

  var pred = vec2<f32>(0.0);
  var tv = vec2<i32>(0);
  if (P.hasTemporal == 1) {
    let tb = clamp(b * P.levelScale, vec2<i32>(0), P.tempBlocks - vec2<i32>(1));
    pred = textureLoad(temporal, tb, 0).xy * P.tempScale;
    tv = vec2<i32>(round(pred));
  }
  // Candidate 0 = zero vector, 1 = temporal prediction, 2.. = full search.
  let side = 2 * P.radius + 1;
  let n = side * side + 2;
  var bc = 1e30;
  var bi = 0;
  for (var k = t; k < n; k += 64) {
    var d = vec2<i32>(0);
    if (k == 1) {
      if (P.hasTemporal == 0) { continue; }
      d = tv;
    } else if (k >= 2) {
      d = vec2<i32>((k - 2) % side - P.radius, (k - 2) / side - P.radius);
    }
    let a = abs(vec2<f32>(d) - pred);
    let c = sad(o, d) + P.lambda * (a.x + a.y);
    if (c < bc || (c == bc && k < bi)) { bc = c; bi = k; }
  }
  wc[t] = bc;
  wi[t] = bi;
  workgroupBarrier();
  for (var st = 32; st > 0; st = st / 2) {
    if (t < st) {
      let c2 = wc[t + st]; let i2 = wi[t + st];
      if (c2 < wc[t] || (c2 == wc[t] && i2 < wi[t])) { wc[t] = c2; wi[t] = i2; }
    }
    workgroupBarrier();
  }
  if (t == 0) {
    let k = wi[0];
    var d = vec2<i32>(0);
    if (k == 1) { d = tv; } else if (k >= 2) { d = vec2<i32>((k - 2) % side - P.radius, (k - 2) / side - P.radius); }
    textureStore(outF, b, vec4<f32>(vec2<f32>(d), sad(o, d), 1.0));
  }
}`;

  const WGSL_ME = /* wgsl */ `
struct MP {
  dims: vec2<i32>, blocks: vec2<i32>,
  coarseBlocks: vec2<i32>, tempBlocks: vec2<i32>,
  hasCoarse: i32, hasTemporal: i32, radius: i32, refine: i32,
  subpel: i32, levelScale: i32, lambda: f32, tempScale: f32,
}
@group(0) @binding(0) var<uniform> P: MP;
@group(0) @binding(1) var srcL: texture_2d<f32>;
@group(0) @binding(2) var dstL: texture_2d<f32>;
@group(0) @binding(3) var coarse: texture_2d<f32>;
@group(0) @binding(4) var temporal: texture_2d<f32>;
@group(0) @binding(5) var outF: texture_storage_2d<rgba16float, write>;

const B: i32 = 8;
var<private> blk: array<f32, 64>;

fn ld(p: vec2<i32>) -> f32 {
  return textureLoad(dstL, clamp(p, vec2<i32>(0), P.dims - vec2<i32>(1)), 0).r;
}
fn sadInt(o: vec2<i32>, d: vec2<i32>) -> f32 {
  var s = 0.0;
  for (var y = 0; y < B; y++) {
    for (var x = 0; x < B; x++) {
      s += abs(blk[y * B + x] - ld(o + vec2<i32>(x, y) + d));
    }
  }
  return s / f32(B * B);
}
fn sadFrac(o: vec2<i32>, d: vec2<f32>) -> f32 {
  let fl = floor(d);
  let fr = d - fl;
  let di = vec2<i32>(fl);
  var s = 0.0;
  for (var y = 0; y < B; y++) {
    for (var x = 0; x < B; x++) {
      let q = o + vec2<i32>(x, y) + di;
      let v = mix(mix(ld(q), ld(q + vec2<i32>(1, 0)), fr.x),
                  mix(ld(q + vec2<i32>(0, 1)), ld(q + vec2<i32>(1, 1)), fr.x), fr.y);
      s += abs(blk[y * B + x] - v);
    }
  }
  return s / f32(B * B);
}
fn penalty(d: vec2<f32>, pred: vec2<f32>) -> f32 {
  let a = abs(d - pred);
  return P.lambda * (a.x + a.y);
}
fn tempVec(b: vec2<i32>) -> vec2<f32> {
  let tb = clamp(b * P.levelScale, vec2<i32>(0), P.tempBlocks - vec2<i32>(1));
  return textureLoad(temporal, tb, 0).xy * P.tempScale;
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let b = vec2<i32>(id.xy);
  if (b.x >= P.blocks.x || b.y >= P.blocks.y) { return; }
  let o = b * B;
  let mx = P.dims - vec2<i32>(1);
  for (var y = 0; y < B; y++) {
    for (var x = 0; x < B; x++) {
      blk[y * B + x] = textureLoad(srcL, clamp(o + vec2<i32>(x, y), vec2<i32>(0), mx), 0).r;
    }
  }

  var pred = vec2<f32>(0.0);
  if (P.hasCoarse == 1) {
    pred = textureLoad(coarse, clamp(b / 2, vec2<i32>(0), P.coarseBlocks - vec2<i32>(1)), 0).xy * 2.0;
  } else if (P.hasTemporal == 1) {
    pred = tempVec(b);
  }

  var best = vec2<i32>(0);
  var bestC = sadInt(o, best) + penalty(vec2<f32>(0.0), pred);

  if (P.hasCoarse == 0) {
    for (var dy = -P.radius; dy <= P.radius; dy++) {
      for (var dx = -P.radius; dx <= P.radius; dx++) {
        let d = vec2<i32>(dx, dy);
        let c = sadInt(o, d) + penalty(vec2<f32>(d), pred);
        if (c < bestC) { bestC = c; best = d; }
      }
    }
  } else {
    let cb = b / 2;
    for (var k = 0; k < 5; k++) {
      var off = vec2<i32>(0);
      if (k == 1) { off = vec2<i32>(-1, 0); } else if (k == 2) { off = vec2<i32>(1, 0); }
      else if (k == 3) { off = vec2<i32>(0, -1); } else if (k == 4) { off = vec2<i32>(0, 1); }
      let cv = textureLoad(coarse, clamp(cb + off, vec2<i32>(0), P.coarseBlocks - vec2<i32>(1)), 0).xy * 2.0;
      let d = vec2<i32>(round(cv));
      let c = sadInt(o, d) + penalty(vec2<f32>(d), pred);
      if (c < bestC) { bestC = c; best = d; }
    }
  }
  if (P.hasTemporal == 1) {
    let d = vec2<i32>(round(tempVec(b)));
    let c = sadInt(o, d) + penalty(vec2<f32>(d), pred);
    if (c < bestC) { bestC = c; best = d; }
  }

  let c0 = best;
  for (var dy = -P.refine; dy <= P.refine; dy++) {
    for (var dx = -P.refine; dx <= P.refine; dx++) {
      if (dx == 0 && dy == 0) { continue; }
      let d = c0 + vec2<i32>(dx, dy);
      let c = sadInt(o, d) + penalty(vec2<f32>(d), pred);
      if (c < bestC) { bestC = c; best = d; }
    }
  }

  var bestF = vec2<f32>(best);
  var rawSad = sadInt(o, best);
  if (P.subpel == 1) {
    var step = 0.5;
    for (var it = 0; it < 2; it++) {
      let cf = bestF;
      for (var k = 0; k < 8; k++) {
        var dir = vec2<f32>(0.0);
        if (k == 0) { dir = vec2<f32>(-1.0, -1.0); } else if (k == 1) { dir = vec2<f32>(0.0, -1.0); }
        else if (k == 2) { dir = vec2<f32>(1.0, -1.0); } else if (k == 3) { dir = vec2<f32>(-1.0, 0.0); }
        else if (k == 4) { dir = vec2<f32>(1.0, 0.0); } else if (k == 5) { dir = vec2<f32>(-1.0, 1.0); }
        else if (k == 6) { dir = vec2<f32>(0.0, 1.0); } else { dir = vec2<f32>(1.0, 1.0); }
        let d = cf + dir * step;
        let s = sadFrac(o, d);
        let c = s + penalty(d, pred);
        if (c < bestC) { bestC = c; bestF = d; rawSad = s; }
      }
      step = step * 0.5;
    }
  }
  textureStore(outF, b, vec4<f32>(bestF, rawSad, 1.0));
}`;

  // 3x3 vector median (keeps the centre vector when it already agrees) and
  // accumulation of match error for scene-change detection.
  const WGSL_SMOOTH = /* wgsl */ `
@group(0) @binding(0) var raw: texture_2d<f32>;
@group(0) @binding(1) var outF: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<storage, read_write> stats: array<atomic<u32>, 2>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(raw));
  let p = vec2<i32>(id.xy);
  if (p.x >= dims.x || p.y >= dims.y) { return; }
  var v: array<vec2<f32>, 9>;
  var k = 0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      v[k] = textureLoad(raw, clamp(p + vec2<i32>(dx, dy), vec2<i32>(0), dims - vec2<i32>(1)), 0).xy;
      k++;
    }
  }
  var bi = 4;
  var bs = 1e9;
  for (var i = 0; i < 9; i++) {
    var s = 0.0;
    for (var j = 0; j < 9; j++) {
      let a = abs(v[i] - v[j]);
      s += a.x + a.y;
    }
    if (s < bs) { bs = s; bi = i; }
  }
  let c = textureLoad(raw, p, 0);
  var outv = v[bi];
  let dv = abs(c.xy - outv);
  if (dv.x + dv.y < 1.0) { outv = c.xy; }
  textureStore(outF, p, vec4<f32>(outv, c.z, 1.0));
  atomicAdd(&stats[0], u32(clamp(c.z, 0.0, 1.0) * 10000.0));
  atomicAdd(&stats[1], 1u);
}`;

  const WGSL_RENDER = /* wgsl */ `
struct RP {
  rectMin: vec2<f32>, rectSize: vec2<f32>,
  fieldScale: vec2<f32>, meSize: vec2<f32>,
  t: f32, mode: u32, cut: f32, errK: f32,
}
@group(0) @binding(0) var<uniform> P: RP;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var fa: texture_2d<f32>;
@group(0) @binding(3) var fb: texture_2d<f32>;
@group(0) @binding(4) var vF: texture_2d<f32>;
@group(0) @binding(5) var vB: texture_2d<f32>;
@group(0) @binding(6) var<storage, read> stats: array<u32, 2>;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[i], 0.0, 1.0);
}
fn sa(uv: vec2<f32>) -> vec3<f32> { return textureSampleLevel(fa, samp, uv, 0.0).rgb; }
fn sb(uv: vec2<f32>) -> vec3<f32> { return textureSampleLevel(fb, samp, uv, 0.0).rgb; }
fn fieldF(uv: vec2<f32>) -> vec2<f32> { return textureSampleLevel(vF, samp, uv * P.fieldScale, 0.0).xy / P.meSize; }
fn fieldB(uv: vec2<f32>) -> vec2<f32> { return -textureSampleLevel(vB, samp, uv * P.fieldScale, 0.0).xy / P.meSize; }

@fragment
fn fs(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let uv = (pos.xy - P.rectMin) / P.rectSize;
  if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
  let t = P.t;
  let A0 = sa(uv);
  let B0 = sb(uv);
  let nearest = select(B0, A0, t < 0.5);
  if (P.mode == 2u) { return vec4<f32>(mix(A0, B0, t), 1.0); }
  if (P.mode == 3u) { return vec4<f32>(nearest, 1.0); }
  let avg = f32(stats[0]) / 10000.0 / max(f32(stats[1]), 1.0);
  if (avg > P.cut) { return vec4<f32>(nearest, 1.0); }

  // Motion through this output pixel at time t (one fixed-point step each).
  var m = fieldF(uv);
  m = fieldF(uv - t * m);
  var w = fieldB(uv);
  w = fieldB(uv + (1.0 - t) * w);

  let a1 = sa(uv - t * m);
  let b1 = sb(uv + (1.0 - t) * m);
  let a2 = sa(uv - t * w);
  let b2 = sb(uv + (1.0 - t) * w);
  let e1 = dot(abs(a1 - b1), vec3<f32>(1.0 / 3.0));
  let e2 = dot(abs(a2 - b2), vec3<f32>(1.0 / 3.0));
  let w1 = exp(-e1 * P.errK);
  let w2 = exp(-e2 * P.errK);
  var col = (mix(a1, b1, t) * w1 + mix(a2, b2, t) * w2) / max(w1 + w2, 1e-5);
  col = mix(col, mix(A0, B0, t), smoothstep(0.10, 0.25, min(e1, e2)));

  if (P.mode == 1u) {
    let mv = m * P.meSize;
    let mag = clamp(length(mv) / 16.0, 0.0, 1.0);
    let ang = select(0.0, atan2(mv.y, mv.x) / 6.2831853, length(mv) > 0.01); // atan2(0,0) is NaN on Metal
    let hue = 0.5 + 0.5 * cos(6.2831853 * (ang + vec3<f32>(0.0, 0.333, 0.667)));
    col = mix(col * 0.5, hue, mag * 0.8);
  }
  return vec4<f32>(col, 1.0);
}`;

  class SmoothPlayEngine {
    static async create(canvas, opts = {}) {
      if (!navigator.gpu) throw new Error("WebGPU not available");
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) throw new Error("No WebGPU adapter");
      const device = await adapter.requestDevice();
      return new SmoothPlayEngine(device, canvas, opts);
    }

    constructor(device, canvas, opts) {
      this.device = device;
      this.canvas = canvas;
      this.opts = Object.assign({ meMaxWidth: 960, cut: 0.04, errK: 12, lambda: 0.004 }, opts);
      this.ctx = canvas.getContext("webgpu");
      this.format = navigator.gpu.getPreferredCanvasFormat();
      this.ctx.configure({ device, format: this.format, alphaMode: "opaque" });
      this.lost = false;
      device.lost.then((info) => { this.lost = true; this.lostReason = info.message; });
      this.stats = { meMs: 0, frames: 0, pairs: 0 };
      this._buildPipelines();
      this.srcW = this.srcH = this.inW = this.inH = 0;
      this.reset();
    }

    _buildPipelines() {
      const d = this.device;
      const C = GPUShaderStage.COMPUTE;
      const F = GPUShaderStage.FRAGMENT;
      const uf = { sampleType: "unfilterable-float" };
      this.sampler = d.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });

      this.lumaBGL = d.createBindGroupLayout({ entries: [
        { binding: 0, visibility: C, buffer: { type: "uniform" } },
        { binding: 1, visibility: C, texture: { sampleType: "float" } },
        { binding: 2, visibility: C, sampler: { type: "filtering" } },
        { binding: 3, visibility: C, storageTexture: { access: "write-only", format: "r32float" } },
      ] });
      this.downBGL = d.createBindGroupLayout({ entries: [
        { binding: 0, visibility: C, texture: uf },
        { binding: 1, visibility: C, storageTexture: { access: "write-only", format: "r32float" } },
      ] });
      this.meBGL = d.createBindGroupLayout({ entries: [
        { binding: 0, visibility: C, buffer: { type: "uniform" } },
        { binding: 1, visibility: C, texture: uf },
        { binding: 2, visibility: C, texture: uf },
        { binding: 3, visibility: C, texture: uf },
        { binding: 4, visibility: C, texture: uf },
        { binding: 5, visibility: C, storageTexture: { access: "write-only", format: "rgba16float" } },
      ] });
      this.smoothBGL = d.createBindGroupLayout({ entries: [
        { binding: 0, visibility: C, texture: uf },
        { binding: 1, visibility: C, storageTexture: { access: "write-only", format: "rgba16float" } },
        { binding: 2, visibility: C, buffer: { type: "storage" } },
      ] });
      this.renderBGL = d.createBindGroupLayout({ entries: [
        { binding: 0, visibility: F, buffer: { type: "uniform" } },
        { binding: 1, visibility: F, sampler: { type: "filtering" } },
        { binding: 2, visibility: F, texture: { sampleType: "float" } },
        { binding: 3, visibility: F, texture: { sampleType: "float" } },
        { binding: 4, visibility: F, texture: { sampleType: "float" } },
        { binding: 5, visibility: F, texture: { sampleType: "float" } },
        { binding: 6, visibility: F, buffer: { type: "read-only-storage" } },
      ] });

      const cp = (code, bgl) => d.createComputePipeline({
        layout: d.createPipelineLayout({ bindGroupLayouts: [bgl] }),
        compute: { module: d.createShaderModule({ code }), entryPoint: "main" },
      });
      this.lumaPipe = cp(WGSL_LUMA, this.lumaBGL);
      this.downPipe = cp(WGSL_DOWN, this.downBGL);
      this.mePipe = cp(WGSL_ME, this.meBGL);
      this.meTopPipe = cp(WGSL_ME_TOP, this.meBGL);
      this.smoothPipe = cp(WGSL_SMOOTH, this.smoothBGL);
      const rm = d.createShaderModule({ code: WGSL_RENDER });
      this.renderPipe = d.createRenderPipeline({
        layout: d.createPipelineLayout({ bindGroupLayouts: [this.renderBGL] }),
        vertex: { module: rm, entryPoint: "vs" },
        fragment: { module: rm, entryPoint: "fs", targets: [{ format: this.format }] },
        primitive: { topology: "triangle-list" },
      });
      this.renderUBO = d.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.dummyField = d.createTexture({ size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
    }

    // (Re)allocate all size-dependent resources for a source of srcW x srcH.
    // Optional 2x upscaler (SmoothPlayUpscaler) applied to every source frame
    // before motion search; takes effect at the next configure().
    setUpscaler(up) {
      if (up === (this.upscaler || null)) return;
      this.upscaler = up;
      this.inW = this.inH = 0;
    }

    configure(inW, inH) {
      const up = this.upscaler || null;
      if (inW === this.inW && inH === this.inH && up === this.configuredUp) return;
      this._destroyResources();
      const d = this.device;
      const T = GPUTextureUsage;
      this.inW = inW;
      this.inH = inH;
      this.configuredUp = up;
      const srcW = up ? inW * 2 : inW, srcH = up ? inH * 2 : inH;
      this.srcW = srcW;
      this.srcH = srcH;
      if (up) {
        up.configure(inW, inH);
        this.upIn = d.createTexture({ size: [inW, inH], format: "rgba8unorm",
          usage: T.TEXTURE_BINDING | T.COPY_DST | T.RENDER_ATTACHMENT });
      }
      const meW = Math.min(this.opts.meMaxWidth, srcW);
      const meH = Math.max(16, Math.round(meW * srcH / srcW));
      this.levelDims = [];
      for (let l = 0; l < LEVELS; l++) {
        this.levelDims.push([Math.max(1, Math.ceil(meW / 2 ** l)), Math.max(1, Math.ceil(meH / 2 ** l))]);
      }
      this.blockDims = this.levelDims.map(([w, h]) => [Math.ceil(w / BLOCK), Math.ceil(h / BLOCK)]);

      this.frames = [];
      this.pyr = [];
      for (let s = 0; s < SLOTS; s++) {
        this.frames.push(d.createTexture({ size: [srcW, srcH], format: "rgba8unorm",
          usage: T.TEXTURE_BINDING | T.COPY_DST | T.RENDER_ATTACHMENT | (up ? T.STORAGE_BINDING : 0) }));
        this.pyr.push(this.levelDims.map(([w, h]) => d.createTexture({ size: [w, h], format: "r32float",
          usage: T.TEXTURE_BINDING | T.STORAGE_BINDING })));
      }
      const fieldTex = (l) => d.createTexture({ size: this.blockDims[l], format: "rgba16float",
        usage: T.TEXTURE_BINDING | T.STORAGE_BINDING });
      // raw[dir][level]; final[dir][pairBuffer]
      this.raw = [0, 1].map(() => this.levelDims.map((_, l) => fieldTex(l)));
      this.final = [0, 1].map(() => [fieldTex(0), fieldTex(0)]);
      this.statBufs = [0, 1].map(() => d.createBuffer({ size: 8,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC }));

      const taps = Math.min(4, Math.max(1, Math.ceil(srcW / meW)));
      this.lumaUBO = d.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      d.queue.writeBuffer(this.lumaUBO, 0, new Uint32Array([meW, meH, taps, 0]));
      this.lumaBG = this.frames.map((f, s) => d.createBindGroup({ layout: this.lumaBGL, entries: [
        { binding: 0, resource: { buffer: this.lumaUBO } },
        { binding: 1, resource: f.createView() },
        { binding: 2, resource: this.sampler },
        { binding: 3, resource: this.pyr[s][0].createView() },
      ] }));
      this.downBG = this.pyr.map((levels) => levels.slice(1).map((tex, i) => d.createBindGroup({
        layout: this.downBGL, entries: [
          { binding: 0, resource: levels[i].createView() },
          { binding: 1, resource: tex.createView() },
        ] })));

      // ME uniforms: [withTemporal][level]
      this.meUBO = [0, 1].map((temporal) => this.levelDims.map((dims, l) => {
        const buf = d.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const top = l === LEVELS - 1;
        const i32 = new Int32Array(16);
        const f32 = new Float32Array(i32.buffer);
        i32.set([dims[0], dims[1], ...this.blockDims[l],
          ...(top ? [1, 1] : this.blockDims[l + 1]), ...this.blockDims[0],
          top ? 0 : 1, temporal, top ? 10 : (l === 0 ? 2 : 1), top ? 0 : (l === 0 ? 2 : 1),
          l === 0 ? 1 : 0, 2 ** l]);
        f32[14] = this.opts.lambda;
        f32[15] = 1 / 2 ** l;
        d.queue.writeBuffer(buf, 0, i32);
        return buf;
      }));
      this.renderBGCache = new Map();
      this.reset();
    }

    _destroyResources() {
      const all = [];
      if (this.frames) all.push(...this.frames, ...this.pyr.flat(), ...this.raw.flat(), ...this.final.flat(), ...this.statBufs);
      if (this.lumaUBO) all.push(this.lumaUBO, ...this.meUBO.flat());
      if (this.upIn) all.push(this.upIn);
      all.forEach((r) => r.destroy());
      this.frames = null;
      this.upIn = null;
    }

    reset() {
      this.history = []; // [{slot, mt}]
      this.pairs = [];   // [{a, b, ta, tb, field}]
      this.nextSlot = 0;
      this.nextField = 0;
      this.lastFieldOf = null;
    }

    // Upload a new source frame (video element, VideoFrame or ImageBitmap) and
    // estimate motion against the previous one.
    pushFrame(source, mediaTime) {
      const d = this.device;
      const slot = this.nextSlot;
      this.nextSlot = (slot + 1) % SLOTS;
      const up = this.configuredUp;
      d.queue.copyExternalImageToTexture({ source }, { texture: up ? this.upIn : this.frames[slot] },
        up ? [this.inW, this.inH] : [this.srcW, this.srcH]);

      const enc = d.createCommandEncoder();
      if (up) up.encode(enc, this.upIn, this.frames[slot]);
      let pass = enc.beginComputePass();
      pass.setPipeline(this.lumaPipe);
      pass.setBindGroup(0, this.lumaBG[slot]);
      pass.dispatchWorkgroups(Math.ceil(this.levelDims[0][0] / 8), Math.ceil(this.levelDims[0][1] / 8));
      pass.setPipeline(this.downPipe);
      for (let l = 1; l < LEVELS; l++) {
        pass.setBindGroup(0, this.downBG[slot][l - 1]);
        pass.dispatchWorkgroups(Math.ceil(this.levelDims[l][0] / 8), Math.ceil(this.levelDims[l][1] / 8));
      }
      pass.end();

      const prev = this.history[this.history.length - 1];
      if (prev) {
        const field = this.nextField;
        this.nextField ^= 1;
        const hasTemporal = this.lastFieldOf !== null ? 1 : 0;
        enc.clearBuffer(this.statBufs[field]);
        pass = enc.beginComputePass();
        for (let dir = 0; dir < 2; dir++) {
          // dir 0: prev -> cur (forward); dir 1: cur -> prev (backward)
          const src = dir === 0 ? prev.slot : slot;
          const dst = dir === 0 ? slot : prev.slot;
          const temporalTex = hasTemporal ? this.final[dir][this.lastFieldOf] : this.dummyField;
          for (let l = LEVELS - 1; l >= 0; l--) {
            const bg = d.createBindGroup({ layout: this.meBGL, entries: [
              { binding: 0, resource: { buffer: this.meUBO[hasTemporal][l] } },
              { binding: 1, resource: this.pyr[src][l].createView() },
              { binding: 2, resource: this.pyr[dst][l].createView() },
              { binding: 3, resource: (l === LEVELS - 1 ? this.dummyField : this.raw[dir][l + 1]).createView() },
              { binding: 4, resource: temporalTex.createView() },
              { binding: 5, resource: this.raw[dir][l].createView() },
            ] });
            pass.setBindGroup(0, bg);
            if (l === LEVELS - 1) {
              pass.setPipeline(this.meTopPipe);
              pass.dispatchWorkgroups(this.blockDims[l][0], this.blockDims[l][1]);
            } else {
              pass.setPipeline(this.mePipe);
              pass.dispatchWorkgroups(Math.ceil(this.blockDims[l][0] / 8), Math.ceil(this.blockDims[l][1] / 8));
            }
          }
          pass.setPipeline(this.smoothPipe);
          pass.setBindGroup(0, d.createBindGroup({ layout: this.smoothBGL, entries: [
            { binding: 0, resource: this.raw[dir][0].createView() },
            { binding: 1, resource: this.final[dir][field].createView() },
            { binding: 2, resource: { buffer: this.statBufs[field] } },
          ] }));
          pass.dispatchWorkgroups(Math.ceil(this.blockDims[0][0] / 8), Math.ceil(this.blockDims[0][1] / 8));
        }
        pass.end();
        this.lastFieldOf = field;
        this.pairs.push({ a: prev.slot, b: slot, ta: prev.mt, tb: mediaTime, field });
        if (this.pairs.length > 2) this.pairs.shift();
        this.stats.pairs++;
      }
      const t0 = performance.now();
      d.queue.submit([enc.finish()]);
      d.queue.onSubmittedWorkDone().then(() => {
        const ms = performance.now() - t0;
        this.stats.meMs = this.stats.meMs ? this.stats.meMs * 0.9 + ms * 0.1 : ms;
      });
      this.history.push({ slot, mt: mediaTime });
      if (this.history.length > 2) this.history.shift();
      this.stats.frames++;
    }

    // Debug: average match error (SAD per pixel, 0..1) of a pair's motion field.
    async readPairError(p) {
      const rb = this.device.createBuffer({ size: 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const enc = this.device.createCommandEncoder();
      enc.copyBufferToBuffer(this.statBufs[p.field], 0, rb, 0, 8);
      this.device.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ);
      const [sum, n] = new Uint32Array(rb.getMappedRange());
      rb.destroy();
      return sum / 10000 / Math.max(n, 1);
    }

    get ready() { return this.pairs.length > 0; }
    get latestTime() { return this.history.length ? this.history[this.history.length - 1].mt : -1; }

    // Pick the source pair around media time tv and the phase t within it.
    pairAt(tv) {
      const ps = this.pairs;
      if (!ps.length) return null;
      for (const p of ps) if (tv >= p.ta && tv <= p.tb) return { p, t: (tv - p.ta) / (p.tb - p.ta) };
      if (tv > ps[ps.length - 1].tb) return { p: ps[ps.length - 1], t: 1 };
      return { p: ps[0], t: 0 };
    }

    // Draw the frame for media time tv. rect = content box inside the canvas
    // in canvas pixels [x, y, w, h]. mode: 0 interpolate, 1 debug vectors,
    // 2 plain blend, 3 nearest frame (no smoothing).
    render(tv, rect, mode = 0) {
      const sel = this.pairAt(tv);
      if (!sel) return null;
      return this.renderPair(sel.p, sel.t, rect, mode);
    }

    renderPair(p, t, rect, mode = 0) {
      const d = this.device;
      const key = `${p.a}:${p.b}:${p.field}`;
      let bg = this.renderBGCache.get(key);
      if (!bg) {
        bg = d.createBindGroup({ layout: this.renderBGL, entries: [
          { binding: 0, resource: { buffer: this.renderUBO } },
          { binding: 1, resource: this.sampler },
          { binding: 2, resource: this.frames[p.a].createView() },
          { binding: 3, resource: this.frames[p.b].createView() },
          { binding: 4, resource: this.final[0][p.field].createView() },
          { binding: 5, resource: this.final[1][p.field].createView() },
          { binding: 6, resource: { buffer: this.statBufs[p.field] } },
        ] });
        this.renderBGCache.set(key, bg);
      }
      const [mw, mh] = this.levelDims[0];
      const [bw, bh] = this.blockDims[0];
      const u = new ArrayBuffer(48);
      const f = new Float32Array(u);
      f.set([rect[0], rect[1], rect[2], rect[3], mw / (bw * BLOCK), mh / (bh * BLOCK), mw, mh, t]);
      new Uint32Array(u)[9] = mode;
      f[10] = this.opts.cut;
      f[11] = this.opts.errK;
      d.queue.writeBuffer(this.renderUBO, 0, u);
      const enc = d.createCommandEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{
        view: this.ctx.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 1 } }] });
      pass.setPipeline(this.renderPipe);
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
      d.queue.submit([enc.finish()]);
      return { t, pair: p };
    }

    destroy() {
      this._destroyResources();
      try { this.ctx.unconfigure(); } catch (_) { /* ignore */ }
      this.device.destroy();
    }
  }

  globalThis.SmoothPlayEngine = SmoothPlayEngine;
})();
