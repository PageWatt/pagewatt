// Trial factoring on WebGPU. The arithmetic is a line-by-line translation of cpu.ts (3 × 32-bit Montgomery
// arithmetic, 32×32 → 64-bit products from 16-bit halves). One workgroup takes SEG consecutive candidates
// q = q0 + i·step: its threads first mark, in workgroup memory, every candidate divisible by a sieve prime
// (each prime r marks i ≡ f mod r, from the per-task table), then gather the candidates left into a list and
// share it out evenly. For each, a thread computes 2^p·2^96 mod q, adds the low 32 bits to the checksum and
// records i if 2^p ≡ 1 (mod q). Integer arithmetic only, so every GPU gives the same answer as the CPU.

import { type FactorResult, type FactorTask, SIEVE_PRIMES, sieveTable } from './plan.ts';

// The few WebGPU names used here (the repo carries no WebGPU type package).
/* eslint-disable @typescript-eslint/no-explicit-any */
type GPUDevice = any;
declare const GPUBufferUsage: Record<'UNIFORM' | 'STORAGE' | 'COPY_DST' | 'COPY_SRC' | 'MAP_READ', number>;
declare const GPUMapMode: { READ: number };

const NS = SIEVE_PRIMES.length;
const MAX_FOUND = 16;
const WG = 128;
/** Candidates per workgroup: a bitmap of SEG bits and a list of up to SEG indices fit in workgroup memory. */
const SEG = 2048;

export const KERNEL = /* wgsl */ `
struct Params { q0: vec3<u32>, p: u32, step: vec2<u32>, n: u32, top: u32, base: u32 }
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> sieve: array<u32, ${NS * 2}>;
@group(0) @binding(2) var<storage, read_write> out: array<atomic<u32>, ${3 + MAX_FOUND}>;

var<workgroup> marks: array<atomic<u32>, ${SEG / 32}>;
var<workgroup> list: array<u32, ${SEG}>;
var<workgroup> count: atomic<u32>;
var<workgroup> sum: atomic<u32>;

fn mul64(a: u32, b: u32) -> vec2<u32> {
  let al = a & 0xffffu; let ah = a >> 16u; let bl = b & 0xffffu; let bh = b >> 16u;
  let ll = al * bl; let lh = al * bh; let hl = ah * bl; let hh = ah * bh;
  let mid = (ll >> 16u) + (lh & 0xffffu) + (hl & 0xffffu);
  return vec2<u32>(a * b, hh + (lh >> 16u) + (hl >> 16u) + (mid >> 16u));
}
fn mac(t: u32, x: u32, y: u32, c: u32) -> vec2<u32> {
  let m = mul64(x, y);
  let s = m.x + t; let c1 = select(0u, 1u, s < t);
  let s2 = s + c; let c2 = select(0u, 1u, s2 < c);
  return vec2<u32>(s2, m.y + c1 + c2);
}
fn geq(a: vec3<u32>, b: vec3<u32>) -> bool {
  if (a.z != b.z) { return a.z > b.z; }
  if (a.y != b.y) { return a.y > b.y; }
  return a.x >= b.x;
}
fn sub3(a: vec3<u32>, b: vec3<u32>) -> vec3<u32> {
  let r0 = a.x - b.x; let br0 = select(0u, 1u, a.x < b.x);
  let t1 = a.y - b.y; let br1a = select(0u, 1u, a.y < b.y);
  let r1 = t1 - br0; let br1 = br1a | select(0u, 1u, t1 < br0);
  return vec3<u32>(r0, r1, a.z - b.z - br1);
}
fn dbl(x: vec3<u32>, q: vec3<u32>) -> vec3<u32> {
  let r = vec3<u32>(x.x << 1u, (x.y << 1u) | (x.x >> 31u), (x.z << 1u) | (x.y >> 31u));
  if (geq(r, q)) { return sub3(r, q); }
  return r;
}
fn montmul(a: vec3<u32>, b: vec3<u32>, q: vec3<u32>, qinv: u32) -> vec3<u32> {
  var T = array<u32, 5>(0u, 0u, 0u, 0u, 0u);
  for (var i = 0u; i < 3u; i++) {
    var C = 0u;
    for (var j = 0u; j < 3u; j++) { let r = mac(T[j], a[j], b[i], C); T[j] = r.x; C = r.y; }
    let s = T[3] + C; T[4] = select(0u, 1u, s < C); T[3] = s;
    let m = T[0] * qinv;
    C = mac(T[0], m, q.x, 0u).y;
    for (var j = 1u; j < 3u; j++) { let r = mac(T[j], m, q[j], C); T[j - 1u] = r.x; C = r.y; }
    let s2 = T[3] + C; T[2] = s2; T[3] = T[4] + select(0u, 1u, s2 < C);
  }
  let r = vec3<u32>(T[0], T[1], T[2]);
  if (T[3] != 0u || geq(r, q)) { return sub3(r, q); }
  return r;
}

@compute @workgroup_size(${WG})
fn main(@builtin(local_invocation_index) t: u32, @builtin(workgroup_id) wg: vec3<u32>, @builtin(num_workgroups) nw: vec3<u32>) {
  let seg = P.base + (wg.x + wg.y * nw.x) * ${SEG}u;
  if (t < ${SEG / 32}u) { atomicStore(&marks[t], 0u); }
  if (t == 0u) { atomicStore(&count, 0u); atomicStore(&sum, 0u); }
  workgroupBarrier();
  // Sieve: prime r divides candidate i exactly when i ≡ f (mod r).
  for (var s = t; s < ${NS}u; s += ${WG}u) {
    let r = sieve[2u * s]; let f = sieve[2u * s + 1u];
    if (f == 0xffffffffu) { continue; }
    for (var j = (f + r - seg % r) % r; j < ${SEG}u; j += r) { atomicOr(&marks[j >> 5u], 1u << (j & 31u)); }
  }
  workgroupBarrier();
  // Gather the candidates left (and below n) into the list.
  if (t < ${SEG / 32}u) {
    let first = seg + t * 32u;
    var keep = ~atomicLoad(&marks[t]);
    if (first >= P.n) { keep = 0u; } else if (P.n - first < 32u) { keep = keep & ((1u << (P.n - first)) - 1u); }
    var at = atomicAdd(&count, countOneBits(keep));
    while (keep != 0u) {
      let b = firstTrailingBit(keep);
      list[at] = t * 32u + b; at++;
      keep = keep & (keep - 1u);
    }
  }
  workgroupBarrier();
  let total = atomicLoad(&count);
  var check = 0u;
  for (var k = t; k < total; k += ${WG}u) {
    let i = seg + list[k];
    // q = q0 + i·step (i < 2^32, step < 2^64: the product fits in 3 limbs)
    let lo = mul64(i, P.step.x); let hi = mul64(i, P.step.y);
    let a1 = lo.y + hi.x; let ca1 = select(0u, 1u, a1 < lo.y);
    let d = vec3<u32>(lo.x, a1, hi.y + ca1);
    let x0 = P.q0.x + d.x; let c0 = select(0u, 1u, x0 < d.x);
    let y0 = P.q0.y + d.y; let cy = select(0u, 1u, y0 < d.y);
    let y1 = y0 + c0; let cy2 = select(0u, 1u, y1 < c0);
    let q = vec3<u32>(x0, y1, P.q0.z + d.z + cy + cy2);

    var inv = q.x;
    for (var m = 0u; m < 4u; m++) { inv = inv * (2u - q.x * inv); }
    let qinv = 0u - inv;
    var one = vec3<u32>(1u, 0u, 0u);
    for (var m = 0u; m < 96u; m++) { one = dbl(one, q); }
    // The five leading bits of p by doubling, the rest bit by bit (as in cpu.ts).
    var x = one;
    for (var m = P.p >> (P.top - 4u); m > 0u; m--) { x = dbl(x, q); }
    for (var b = i32(P.top) - 5; b >= 0; b--) {
      x = montmul(x, x, q, qinv);
      if (((P.p >> u32(b)) & 1u) == 1u) { x = dbl(x, q); }
    }
    check += x.x;
    if (all(x == one)) {
      let c = atomicAdd(&out[2], 1u);
      if (c < ${MAX_FOUND}u) { atomicStore(&out[3u + c], i); }
    }
  }
  atomicAdd(&sum, check);
  workgroupBarrier();
  if (t == 0u) { atomicAdd(&out[0], total); atomicAdd(&out[1], atomicLoad(&sum)); }
}`;

export interface GpuFactor { run(t: FactorTask): Promise<FactorResult>; destroy(): void }

/** Candidates per dispatch (a multiple of SEG): small enough that one dispatch stays well under a second on a slow GPU. */
const BATCH = 1 << 20;

export async function gpuFactor(device: GPUDevice): Promise<GpuFactor> {
  const module = device.createShaderModule({ code: KERNEL });
  const info = await module.getCompilationInfo();
  const errs = (info.messages as Array<{ type: string; message: string }>).filter(m => m.type === 'error');
  if (errs.length) throw new Error(`trial-factoring kernel did not compile: ${errs.map(e => e.message).join('; ')}`);
  const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
  const params = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const sieve = device.createBuffer({ size: NS * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const out = device.createBuffer({ size: (3 + MAX_FOUND) * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size: (3 + MAX_FOUND) * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: params } }, { binding: 1, resource: { buffer: sieve } }, { binding: 2, resource: { buffer: out } }] });
  return {
    async run(t) {
      const q0 = BigInt(t.q0), step = BigInt(t.step);
      const u = new Uint32Array(12);
      u.set([Number(q0 & 0xffffffffn), Number((q0 >> 32n) & 0xffffffffn), Number(q0 >> 64n), t.p, Number(step & 0xffffffffn), Number(step >> 32n), t.n, 31 - Math.clz32(t.p), 0]);
      device.queue.writeBuffer(sieve, 0, sieveTable(t));
      device.queue.writeBuffer(out, 0, new Uint32Array(3 + MAX_FOUND));
      for (let base = 0; base < t.n; base += BATCH) {
        u[8] = base;
        device.queue.writeBuffer(params, 0, u);
        const groups = Math.ceil(Math.min(BATCH, t.n - base) / SEG);
        const enc = device.createCommandEncoder();
        const pass = enc.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bind);
        pass.dispatchWorkgroups(Math.min(groups, 65535), Math.ceil(groups / 65535));
        pass.end();
        device.queue.submit([enc.finish()]);
        await device.queue.onSubmittedWorkDone(); // one batch at a time, so the cap's pauses apply between batches
      }
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(out, 0, read, 0, (3 + MAX_FOUND) * 4);
      device.queue.submit([enc.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const r = new Uint32Array(read.getMappedRange().slice(0));
      read.unmap();
      const found = Math.min(r[2]!, MAX_FOUND);
      const factors = [...r.subarray(3, 3 + found)].sort((a, b) => a - b).map(i => String(q0 + BigInt(i) * step));
      return { factors, tested: r[0]!, check: r[1]! };
    },
    destroy() { for (const b of [params, sieve, out, read]) b.destroy(); }
  };
}
