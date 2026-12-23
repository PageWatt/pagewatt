var B=(()=>{let t=new Uint8Array(65536),e=[];for(let r=2;r<65536;r++)if(!t[r]){r>=13&&e.push(r);for(let u=r*r;u<65536;u+=r)t[u]=1}return e})(),A=4294967295,U=1<<27,M=95;function G(t){let e=t;if(!e||typeof e!="object"||!Number.isInteger(e.p)||e.p<1e3||e.p>=2**32||!Number.isInteger(e.n)||e.n<1||e.n>U||typeof e.q0!="string"||!/^\d{1,30}$/.test(e.q0)||typeof e.step!="string"||!/^\d{1,20}$/.test(e.step))throw new Error("not a trial-factoring task");let r=BigInt(e.q0),u=BigInt(e.step);if(u!==2n*BigInt(e.p)*BigInt(4620)||(r-1n)%(2n*BigInt(e.p))!==0n)throw new Error("task numbers are not of the form 2kp+1");if(r<=BigInt(65536)||r+BigInt(e.n-1)*u>=1n<<BigInt(M))throw new Error("task is outside the supported bit range");return e}function I(t){let e=BigInt(t.q0),r=BigInt(t.step),u=new Uint32Array(B.length*2);return B.forEach((n,o)=>{let i=Number(e%BigInt(n)),s=Number(r%BigInt(n));u[2*o]=n,u[2*o+1]=s===0?A:(n-i)%n*F(s,n)%n}),u}function F(t,e){let r=1,u=t%e,n=e-2;for(;n>0;)n&1&&(r=r*u%e),u=u*u%e,n>>=1;return r}function R(t,e){let r=t&65535,u=t>>>16,n=e&65535,o=e>>>16,i=r*n,s=r*o,f=u*n,m=u*o,a=(i>>>16)+(s&65535)+(f&65535);return[Math.imul(t,e)>>>0,m+(s>>>16)+(f>>>16)+(a>>>16)>>>0]}function v(t,e,r,u){let[n,o]=R(e,r),i=n+t>>>0,s=i<t?1:0,f=i+u>>>0,m=f<u?1:0;return[f,o+s+m>>>0]}function E(t,e){for(let r=2;r>=0;r--)if(t[r]!==e[r])return t[r]>e[r];return!0}function q(t,e){let r=t[0]-e[0]>>>0,u=t[0]<e[0]?1:0,n=t[1]-e[1]>>>0,o=t[1]<e[1]?1:0,i=n-u>>>0,s=o|(n<u?1:0),f=t[2]-e[2]-s>>>0;return[r,i,f]}function k(t,e){let r=[t[0]<<1>>>0,(t[1]<<1|t[0]>>>31)>>>0,(t[2]<<1|t[1]>>>31)>>>0];return E(r,e)?q(r,e):r}function _(t,e,r,u){let n=[0,0,0,0,0];for(let i=0;i<3;i++){let s=0;for(let c=0;c<3;c++){let[l,b]=v(n[c],t[c],e[i],s);n[c]=l,s=b}let f=n[3]+s>>>0;n[4]=f<s?1:0,n[3]=f;let m=Math.imul(n[0],u)>>>0;s=v(n[0],m,r[0],0)[1];for(let c=1;c<3;c++){let[l,b]=v(n[c],m,r[c],s);n[c-1]=l,s=b}let a=n[3]+s>>>0;n[2]=a,n[3]=n[4]+(a<s?1:0)>>>0}let o=[n[0],n[1],n[2]];return n[3]!==0||E(o,r)?q(o,r):o}function j(t){let e=t;for(let r=0;r<4;r++)e=Math.imul(e,2-Math.imul(t,e)>>>0)>>>0;return 0-e>>>0}function N(t,e){let r=j(e[0]),u=[1,0,0];for(let i=0;i<96;i++)u=k(u,e);let n=31-Math.clz32(t),o=u;for(let i=t>>>n-4;i>0;i--)o=k(o,e);for(let i=n-5;i>=0;i--)o=_(o,o,e,r),t>>>i&1&&(o=k(o,e));return{x:o,one:o[0]===u[0]&&o[1]===u[1]&&o[2]===u[2]}}var $=t=>[Number(t&0xffffffffn),Number(t>>32n&0xffffffffn),Number(t>>64n)];function z(t){let e=I(t),r=BigInt(t.q0),u=BigInt(t.step),n=[],o=0,i=0;for(let s=0;s<t.n;s++){let f=!1;for(let l=0;l<e.length&&!f;l+=2)f=s%e[l]===e[l+1];if(f)continue;let m=r+BigInt(s)*u,{x:a,one:c}=N(t.p,$(m));o++,i=i+a[0]>>>0,c&&n.push(String(m))}return{factors:n,tested:o,check:i}}var T=B.length,x=16,S=128,g=2048,O=`
struct Params { q0: vec3<u32>, p: u32, step: vec2<u32>, n: u32, top: u32, base: u32 }
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> sieve: array<u32, ${T*2}>;
@group(0) @binding(2) var<storage, read_write> out: array<atomic<u32>, ${3+x}>;

var<workgroup> marks: array<atomic<u32>, ${g/32}>;
var<workgroup> list: array<u32, ${g}>;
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

@compute @workgroup_size(${S})
fn main(@builtin(local_invocation_index) t: u32, @builtin(workgroup_id) wg: vec3<u32>, @builtin(num_workgroups) nw: vec3<u32>) {
  let seg = P.base + (wg.x + wg.y * nw.x) * ${g}u;
  if (t < ${g/32}u) { atomicStore(&marks[t], 0u); }
  if (t == 0u) { atomicStore(&count, 0u); atomicStore(&sum, 0u); }
  workgroupBarrier();
  // Sieve: prime r divides candidate i exactly when i \u2261 f (mod r).
  for (var s = t; s < ${T}u; s += ${S}u) {
    let r = sieve[2u * s]; let f = sieve[2u * s + 1u];
    if (f == 0xffffffffu) { continue; }
    for (var j = (f + r - seg % r) % r; j < ${g}u; j += r) { atomicOr(&marks[j >> 5u], 1u << (j & 31u)); }
  }
  workgroupBarrier();
  // Gather the candidates left (and below n) into the list.
  if (t < ${g/32}u) {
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
  for (var k = t; k < total; k += ${S}u) {
    let i = seg + list[k];
    // q = q0 + i\xB7step (i < 2^32, step < 2^64: the product fits in 3 limbs)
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
      if (c < ${x}u) { atomicStore(&out[3u + c], i); }
    }
  }
  atomicAdd(&sum, check);
  workgroupBarrier();
  if (t == 0u) { atomicAdd(&out[0], total); atomicAdd(&out[1], atomicLoad(&sum)); }
}`,L=1<<20;async function D(t){let e=t.createShaderModule({code:O}),u=(await e.getCompilationInfo()).messages.filter(a=>a.type==="error");if(u.length)throw new Error(`trial-factoring kernel did not compile: ${u.map(a=>a.message).join("; ")}`);let n=await t.createComputePipelineAsync({layout:"auto",compute:{module:e,entryPoint:"main"}}),o=t.createBuffer({size:48,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),i=t.createBuffer({size:T*8,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST}),s=t.createBuffer({size:(3+x)*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC}),f=t.createBuffer({size:(3+x)*4,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST}),m=t.createBindGroup({layout:n.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:o}},{binding:1,resource:{buffer:i}},{binding:2,resource:{buffer:s}}]});return{async run(a){let c=BigInt(a.q0),l=BigInt(a.step),b=new Uint32Array(12);b.set([Number(c&0xffffffffn),Number(c>>32n&0xffffffffn),Number(c>>64n),a.p,Number(l&0xffffffffn),Number(l>>32n),a.n,31-Math.clz32(a.p),0]),t.queue.writeBuffer(i,0,I(a)),t.queue.writeBuffer(s,0,new Uint32Array(3+x));for(let p=0;p<a.n;p+=L){b[8]=p,t.queue.writeBuffer(o,0,b);let y=Math.ceil(Math.min(L,a.n-p)/g),w=t.createCommandEncoder(),d=w.beginComputePass();d.setPipeline(n),d.setBindGroup(0,m),d.dispatchWorkgroups(Math.min(y,65535),Math.ceil(y/65535)),d.end(),t.queue.submit([w.finish()]),await t.queue.onSubmittedWorkDone()}let P=t.createCommandEncoder();P.copyBufferToBuffer(s,0,f,0,(3+x)*4),t.queue.submit([P.finish()]),await f.mapAsync(GPUMapMode.READ);let h=new Uint32Array(f.getMappedRange().slice(0));f.unmap();let C=Math.min(h[2],x);return{factors:[...h.subarray(3,3+C)].sort((p,y)=>p-y).map(p=>String(c+BigInt(p)*l)),tested:h[0],check:h[1]}},destroy(){for(let a of[o,i,s,f])a.destroy()}}}export{G as checkTask,D as gpuFactor,z as runCpu};
