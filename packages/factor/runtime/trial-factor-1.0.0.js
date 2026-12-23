var b=(()=>{let e=[];for(let t=13;e.length<64;t+=2)[...Array(Math.floor(Math.sqrt(t))-1)].every((r,u)=>t%(u+2)!==0)&&e.push(t);return e})(),A=1<<27,L=95;function U(e){let t=e;if(!t||typeof t!="object"||!Number.isInteger(t.p)||t.p<1e3||t.p>=2**32||!Number.isInteger(t.n)||t.n<1||t.n>A||typeof t.q0!="string"||!/^\d{1,30}$/.test(t.q0)||typeof t.step!="string"||!/^\d{1,20}$/.test(t.step))throw new Error("not a trial-factoring task");let r=BigInt(t.q0),u=BigInt(t.step);if(u!==2n*BigInt(t.p)*BigInt(4620)||(r-1n)%(2n*BigInt(t.p))!==0n)throw new Error("task numbers are not of the form 2kp+1");if(r<=331n||r+BigInt(t.n-1)*u>=1n<<BigInt(L))throw new Error("task is outside the supported bit range");return t}function d(e){let t=BigInt(e.q0),r=BigInt(e.step),u=new Uint32Array(b.length*2);return b.forEach((n,o)=>{u[2*o]=Number(t%BigInt(n)),u[2*o+1]=Number(r%BigInt(n))}),u}function M(e,t){let r=e&65535,u=e>>>16,n=t&65535,o=t>>>16,c=r*n,s=r*o,f=u*n,m=u*o,i=(c>>>16)+(s&65535)+(f&65535);return[Math.imul(e,t)>>>0,m+(s>>>16)+(f>>>16)+(i>>>16)>>>0]}function S(e,t,r,u){let[n,o]=M(t,r),c=n+e>>>0,s=c<e?1:0,f=c+u>>>0,m=f<u?1:0;return[f,o+s+m>>>0]}function k(e,t){for(let r=2;r>=0;r--)if(e[r]!==t[r])return e[r]>t[r];return!0}function E(e,t){let r=e[0]-t[0]>>>0,u=e[0]<t[0]?1:0,n=e[1]-t[1]>>>0,o=e[1]<t[1]?1:0,c=n-u>>>0,s=o|(n<u?1:0),f=e[2]-t[2]-s>>>0;return[r,c,f]}function q(e,t){let r=[e[0]<<1>>>0,(e[1]<<1|e[0]>>>31)>>>0,(e[2]<<1|e[1]>>>31)>>>0];return k(r,t)?E(r,t):r}function R(e,t,r,u){let n=[0,0,0,0,0];for(let c=0;c<3;c++){let s=0;for(let a=0;a<3;a++){let[l,g]=S(n[a],e[a],t[c],s);n[a]=l,s=g}let f=n[3]+s>>>0;n[4]=f<s?1:0,n[3]=f;let m=Math.imul(n[0],u)>>>0;s=S(n[0],m,r[0],0)[1];for(let a=1;a<3;a++){let[l,g]=S(n[a],m,r[a],s);n[a-1]=l,s=g}let i=n[3]+s>>>0;n[2]=i,n[3]=n[4]+(i<s?1:0)>>>0}let o=[n[0],n[1],n[2]];return n[3]!==0||k(o,r)?E(o,r):o}function F(e){let t=e;for(let r=0;r<4;r++)t=Math.imul(t,2-Math.imul(e,t)>>>0)>>>0;return 0-t>>>0}function G(e,t){let r=F(t[0]),u=[1,0,0];for(let o=0;o<96;o++)u=q(u,t);let n=u;for(let o=31-Math.clz32(e);o>=0;o--)n=R(n,n,t,r),e>>>o&1&&(n=q(n,t));return{x:n,one:n[0]===u[0]&&n[1]===u[1]&&n[2]===u[2]}}var N=e=>[Number(e&0xffffffffn),Number(e>>32n&0xffffffffn),Number(e>>64n)];function _(e){let t=d(e),r=BigInt(e.q0),u=BigInt(e.step),n=[],o=0,c=0;for(let s=0;s<e.n;s++){let f=!1;for(let l=0;l<b.length&&!f;l++)f=(t[2*l]+s%b[l]*t[2*l+1])%b[l]===0;if(f)continue;let m=r+BigInt(s)*u,{x:i,one:a}=G(e.p,N(m));o++,c=c+i[0]>>>0,a&&n.push(String(m))}return{factors:n,tested:o,check:c}}var I=b.length,x=16,v=128,j=`
struct Params { q0: vec3<u32>, p: u32, step: vec2<u32>, n: u32, top: u32, base: u32 }
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> sieve: array<u32, ${I*2}>;
@group(0) @binding(2) var<storage, read_write> out: array<atomic<u32>, ${3+x}>;

const PRIMES = array<u32, ${I}>(${b.join("u, ")}u);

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

@compute @workgroup_size(${v})
fn main(@builtin(global_invocation_id) id: vec3<u32>, @builtin(num_workgroups) nw: vec3<u32>) {
  let i = P.base + id.x + id.y * nw.x * ${v}u;
  if (i >= P.n) { return; }
  for (var s = 0u; s < ${I}u; s++) {
    let r = PRIMES[s];
    if ((sieve[2u * s] + (i % r) * sieve[2u * s + 1u]) % r == 0u) { return; }
  }
  // q = q0 + i\xB7step (i < 2^32, step < 2^64: the product fits in 3 limbs)
  let lo = mul64(i, P.step.x); let hi = mul64(i, P.step.y);
  let a1 = lo.y + hi.x; let ca1 = select(0u, 1u, a1 < lo.y);
  let d = vec3<u32>(lo.x, a1, hi.y + ca1);
  let x0 = P.q0.x + d.x; let c0 = select(0u, 1u, x0 < d.x);
  let y0 = P.q0.y + d.y; let cy = select(0u, 1u, y0 < d.y);
  let y1 = y0 + c0; let cy2 = select(0u, 1u, y1 < c0);
  let q = vec3<u32>(x0, y1, P.q0.z + d.z + cy + cy2);

  var inv = q.x;
  for (var k = 0u; k < 4u; k++) { inv = inv * (2u - q.x * inv); }
  let qinv = 0u - inv;
  var one = vec3<u32>(1u, 0u, 0u);
  for (var k = 0u; k < 96u; k++) { one = dbl(one, q); }
  var x = one;
  for (var b = i32(P.top); b >= 0; b--) {
    x = montmul(x, x, q, qinv);
    if (((P.p >> u32(b)) & 1u) == 1u) { x = dbl(x, q); }
  }
  atomicAdd(&out[0], 1u);
  atomicAdd(&out[1], x.x);
  if (all(x == one)) {
    let k = atomicAdd(&out[2], 1u);
    if (k < ${x}u) { atomicStore(&out[3u + k], i); }
  }
}`,C=1<<18;async function z(e){let t=e.createShaderModule({code:j}),u=(await t.getCompilationInfo()).messages.filter(i=>i.type==="error");if(u.length)throw new Error(`trial-factoring kernel did not compile: ${u.map(i=>i.message).join("; ")}`);let n=await e.createComputePipelineAsync({layout:"auto",compute:{module:t,entryPoint:"main"}}),o=e.createBuffer({size:48,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),c=e.createBuffer({size:I*8,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST}),s=e.createBuffer({size:(3+x)*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC}),f=e.createBuffer({size:(3+x)*4,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST}),m=e.createBindGroup({layout:n.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:o}},{binding:1,resource:{buffer:c}},{binding:2,resource:{buffer:s}}]});return{async run(i){let a=BigInt(i.q0),l=BigInt(i.step),g=new Uint32Array(12);g.set([Number(a&0xffffffffn),Number(a>>32n&0xffffffffn),Number(a>>64n),i.p,Number(l&0xffffffffn),Number(l>>32n),i.n,31-Math.clz32(i.p),0]),e.queue.writeBuffer(c,0,d(i)),e.queue.writeBuffer(s,0,new Uint32Array(3+x));for(let p=0;p<i.n;p+=C){g[8]=p,e.queue.writeBuffer(o,0,g);let h=Math.ceil(Math.min(C,i.n-p)/v),T=e.createCommandEncoder(),B=T.beginComputePass();B.setPipeline(n),B.setBindGroup(0,m),B.dispatchWorkgroups(Math.min(h,65535),Math.ceil(h/65535)),B.end(),e.queue.submit([T.finish()]),await e.queue.onSubmittedWorkDone()}let P=e.createCommandEncoder();P.copyBufferToBuffer(s,0,f,0,(3+x)*4),e.queue.submit([P.finish()]),await f.mapAsync(GPUMapMode.READ);let y=new Uint32Array(f.getMappedRange().slice(0));f.unmap();let w=Math.min(y[2],x);return{factors:[...y.subarray(3,3+w)].sort((p,h)=>p-h).map(p=>String(a+BigInt(p)*l)),tested:y[0],check:y[1]}},destroy(){for(let i of[o,c,s,f])i.destroy()}}}export{U as checkTask,z as gpuFactor,_ as runCpu};
