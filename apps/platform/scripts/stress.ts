// Load and abuse test of a LOCAL platform: simulated contributors (no model runs, no browser) against wrangler dev.
//   node scripts/stress.ts [http://localhost:8799]
// Start the platform first, with a throwaway state folder: see "Stress test" in README.md.
// It refuses any address that is not this computer, so it can never load the hosted network.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JobSpec } from '@pagewatt/spec';

const base = new URL(process.argv[2] ?? 'http://localhost:8799');
if (!['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)) throw new Error('This test only runs against a platform on this computer.');
const API = `${base.origin}/v1`;
const token = readFileSync(join(import.meta.dirname, '../.dev.vars'), 'utf8').match(/^ADMIN_TOKEN=(.+)$/m)![1]!.trim().replace(/^"|"$/g, '');
const admin = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const spec = (name: string): JobSpec => ({ ...JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples/sentiment-distilbert.job.json'), 'utf8')), name });
const run = Date.now().toString(36);

let requests = 0, serverErrors = 0, limited = 0;
const times: number[] = [];
/** from: the address the request claims to come from (only a local platform believes it). */
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }, from = '198.51.100.1') {
  const t = performance.now();
  const r = await fetch(API + path, { method, headers: { ...headers, 'cf-connecting-ip': from }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await r.text();
  requests++; times.push(performance.now() - t);
  if (r.status >= 500) { serverErrors++; console.log(`  ${r.status} on ${method} ${path}: ${text.slice(0, 160)}`); }
  if (r.status === 429) limited++;
  let data: any = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, data, text };
}

// ---- Simulated work: a label computed from the text stands in for the model's answer ----
type Output = Array<{ label: string; score: number }>;
const answer = (positive: boolean, score: number): Output => [{ label: positive ? 'POSITIVE' : 'NEGATIVE', score }, { label: positive ? 'NEGATIVE' : 'POSITIVE', score: 1 - score }];
const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
const truth = (input: string) => answer(hash(input) % 2 === 0, .6 + hash(input) % 40 / 100);
const lie = (input: string) => answer(hash(input) % 2 !== 0, .99);
type Worker = (input: string, done: number) => Output;
const honest: Worker = truth;
const random: Worker = () => answer(Math.random() < .5, .5 + Math.random() / 2);
const patient: Worker = (input, done) => (done < 40 ? truth(input) : random(input, done)); // earns trust, then cheats
const colluding: Worker = lie; // many keys of one person, all giving the same false answer

const device = { backends: ['webgpu'], cap: 30, memoryGB: 8, shaderF16: true };
const rates = { [`${spec('x').model.sha256}|webgpu`]: 3 };

async function job(site: string, n: number): Promise<string> {
  const inputs = Array.from({ length: n }, (_, k) => ({ ref: `t${k}`, input: `Simulated public sentence number ${k} of ${site}.` }));
  const r = await call('POST', `/sites/${site}/jobs`, { spec: spec(`stress-${site}`), inputs }, admin);
  if (!r.data?.id) throw new Error(`job not created: ${r.status} ${r.text.slice(0, 300)}`);
  return r.data.id;
}

/** Contributors take and submit work until the job is done. Returns what was wrong in the accepted results. */
async function crowd(site: string, tasks: number, kinds: Array<[Worker, number]>) {
  const id = await job(site, tasks);
  const people = kinds.flatMap(([work, n], k) => Array.from({ length: n }, (_, i) => ({ work, key: `stress-${run}-${site}-${k}-${i}`.padEnd(16, '0').slice(0, 64), done: 0, out: false, ip: `10.0.${k}.${i % 250}` })));
  const before = requests, start = performance.now();
  times.length = 0;
  let finished = false, idle = 0, turn = 0;
  const loop = async () => {
    while (!finished) {
      const p = people[turn++ % people.length]!;
      if (p.out) { if (people.every(x => x.out)) return; continue; }
      const l = (await call('POST', '/lease', { site, contributor: p.key, device, rates }, undefined, p.ip)).data;
      if (!l?.lease) {
        if (/not accepted/.test(l?.reason ?? '')) p.out = true;
        else if (++idle % 50 === 0) finished = (await call('GET', `/sites/${site}/jobs/${id}`, undefined, admin)).data?.state !== 'active';
        if (idle > 20_000) return;
        continue;
      }
      await call('POST', '/submit', { site, lease: l.lease, contributor: p.key, busySeconds: 1, results: l.tasks.map((t: { id: string; input: string }) => ({ id: t.id, output: p.work(t.input, p.done++) })) }, undefined, p.ip);
    }
  };
  await Promise.all(Array.from({ length: Math.min(40, people.length) }, loop));
  const seconds = (performance.now() - start) / 1000, sorted = [...times].sort((a, b) => a - b), used = requests - before;
  let wrong = 0, total = 0;
  for (let after = -1; ;) {
    const r = await call('GET', `/sites/${site}/jobs/${id}/results?after=${after}&limit=500`, undefined, admin);
    const rows: Array<{ seq: number; ref: string; output: Output }> = r.data?.results ?? r.text.trim().split('\n').filter(Boolean).map(x => JSON.parse(x));
    for (const x of rows) { total++; if (x.output[0]!.label !== truth(`Simulated public sentence number ${x.ref.slice(1)} of ${site}.`)[0]!.label) wrong++; }
    if (rows.length < 500) break;
    after = rows.at(-1)!.seq;
  }
  return { people: people.length, banned: people.filter(p => p.out).length, total, wrong, seconds, requests: used, p50: sorted[sorted.length >> 1]!, p95: sorted[Math.floor(sorted.length * .95)]! };
}
const report = (name: string, r: Awaited<ReturnType<typeof crowd>>) =>
  console.log(`${name}: ${r.total} results, ${r.wrong} wrong (${(r.wrong / Math.max(1, r.total) * 100).toFixed(1)}%), ${r.banned} of ${r.people} keys refused, ${r.requests} requests in ${r.seconds.toFixed(1)} s (${(r.requests / r.seconds).toFixed(0)}/s, median ${r.p50.toFixed(0)} ms, 95% under ${r.p95.toFixed(0)} ms)`);

// ---- 1. Malformed and unauthorized requests: refused, never a server error, nothing stored ----
async function malformed() {
  const site = `stress-bad-${run}`, id = await job(site, 20), key = `stress-bad-${run}-key-0000`, other = `stress-bad-${run}-key-1111`;
  const l = (await call('POST', '/lease', { site, contributor: key, device, rates })).data;
  const t = l.tasks[0], good = [{ id: t.id, output: truth(t.input) }], s = { site, lease: l.lease, contributor: key, busySeconds: 1 };
  const deep = '['.repeat(20_000) + ']'.repeat(20_000);
  const cases: Array<[string, string, string, unknown, (r: { status: number; data: any }) => boolean, Record<string, string>?]> = [
    ['lease, not JSON', 'POST', '/lease', '{oops', r => r.status === 400],
    ['lease, null', 'POST', '/lease', 'null', r => r.status === 400],
    ['lease, site is an object', 'POST', '/lease', { site: {}, contributor: key, device }, r => r.status === 400],
    ['lease, short key', 'POST', '/lease', { site, contributor: 'x', device }, r => r.status === 400],
    ['lease, SQL in the key', 'POST', '/lease', { site, contributor: "x'; DROP TABLE tasks; --", device }, r => r.status === 400],
    ['lease, false backend', 'POST', '/lease', { site, contributor: other, device: { backends: ['cuda'] } }, r => r.status === 400],
    ['lease, odd device values', 'POST', '/lease', { site, contributor: other, device: { backends: ['webgpu'], cap: 'a', memoryGB: -1, shaderF16: {} }, rates: { x: 'y' } }, r => r.status < 500],
    ['lease, rates not an object', 'POST', '/lease', { site, contributor: other, device, rates: 5 }, r => r.status < 500],
    ['submit, no results', 'POST', '/submit', { ...s, results: 'x' }, r => r.status === 400],
    ['submit, results of null', 'POST', '/submit', { ...s, lease: 'unknown', results: [null, 1] }, r => r.status < 500 && !r.data?.accepted],
    ['submit, unknown lease', 'POST', '/submit', { ...s, lease: crypto.randomUUID(), results: good }, r => r.data?.accepted === 0],
    ["submit, someone else's lease", 'POST', '/submit', { ...s, contributor: other, results: good }, r => r.data?.accepted === 0],
    ['submit, deep JSON', 'POST', '/submit', `{"site":"${site}","lease":"${crypto.randomUUID()}","contributor":"${key}","results":[${deep}]}`, r => r.status < 500 && !r.data?.accepted],
    ['job without a token', 'POST', `/sites/${site}/jobs`, { spec: spec('x'), inputs: [{ ref: 'a', input: 'b' }] }, r => r.status === 401 || r.status === 403],
    ['job with a false token', 'POST', `/sites/${site}/jobs`, { spec: spec('x'), inputs: [{ ref: 'a', input: 'b' }] }, r => r.status === 401 || r.status === 403, { authorization: 'Bearer wrong', 'content-type': 'application/json' }],
    ['job with a program', 'POST', `/sites/${site}/jobs`, { spec: { ...spec('x'), runtime: 'javascript', program: 'fetch("https://example.org")' }, inputs: [{ ref: 'a', input: 'b' }] }, r => r.status >= 400 && r.status < 500, admin],
    ['job with a model without hashes', 'POST', `/sites/${site}/jobs`, { spec: { ...spec('x'), model: { ...spec('x').model, sha256: 'abc', files: {} } }, inputs: [{ ref: 'a', input: 'b' }] }, r => r.status >= 400 && r.status < 500, admin],
    ['pause without a token', 'POST', '/admin/controls/pause', { paused: true }, r => r.status === 401 || r.status === 403],
    ['results of an unknown job', 'GET', `/sites/${site}/jobs/${crypto.randomUUID()}/results`, undefined, r => !r.data?.results?.length]
  ];
  let bad = 0;
  for (const [name, method, path, body, ok, headers] of cases) {
    const r = await call(method, path, body, headers);
    if (!ok(r)) { bad++; console.log(`  NOT REFUSED PROPERLY: ${name}: ${r.status} ${r.text.slice(0, 200)}`); }
  }
  // Malformed results inside a valid lease, then the same lease again.
  const huge = await call('POST', '/submit', { ...s, results: [null, { id: t.id, output: 'x'.repeat(200_000) }, { id: 'foreign', output: truth('x') }] });
  if (huge.status >= 500 || huge.data?.accepted) { bad++; console.log(`  NOT REFUSED PROPERLY: malformed results in a valid lease: ${huge.status} ${huge.text.slice(0, 200)}`); }
  const again = await call('POST', '/submit', { ...s, results: good });
  if (huge.status < 500 && again.data?.accepted !== 0) { bad++; console.log(`  NOT REFUSED PROPERLY: lease used twice: ${again.text.slice(0, 200)}`); }
  console.log(`Malformed requests: ${cases.length + 2 - bad} of ${cases.length + 2} refused properly`);
}

// ---- 6. Emergency stop: how long until no one gets work, and until work resumes ----
async function emergency() {
  const site = `stress-stop-${run}`;
  await job(site, 3000);
  let n = 0;
  const working = async () => !!(await call('POST', '/lease', { site, contributor: `stress-stop-${run}-${n++}`.padEnd(16, '0'), device }, undefined, `10.1.${n >> 8}.${n & 255}`)).data?.lease;
  const until = async (want: boolean) => { const t = performance.now(); while ((await working()) !== want) { if (performance.now() - t > 60_000) return 'not within 60 s'; await new Promise(r => setTimeout(r, 100)); } return `${((performance.now() - t) / 1000).toFixed(1)} s`; };
  if (!(await working())) throw new Error('no work before the stop');
  const set = (paused: boolean) => call('POST', '/admin/controls/pause', { paused }, admin);
  await set(true);
  const stop = await until(false);
  let leaked = 0;
  for (let i = 0; i < 200; i++) if (await working()) leaked++;
  await set(false);
  console.log(`Emergency stop: no more work after ${stop}, ${leaked} of 200 later requests got work, work again ${await until(true)} after resuming`);
}

/** One address sending as fast as it can: the limit must answer before storage is touched. */
async function flood() {
  const site = `stress-flood-${run}`, before = limited;
  await job(site, 50);
  let i = 0;
  const loop = async () => { while (i < 1500) await call('POST', '/lease', { site, contributor: `stress-flood-${run}-${i++}`.padEnd(16, '0'), device }, undefined, '203.0.113.9'); };
  await Promise.all(Array.from({ length: 30 }, loop));
  console.log(`Flood from one address: ${limited - before} of 1500 requests refused with 429`);
}

const only = process.argv[3]?.split(',');
const step = async (name: string, f: () => Promise<unknown>) => { if (!only || only.includes(name)) await f(); };
await step('malformed', malformed);
await step('load', async () => {
  const r = await crowd(`stress-load-${run}`, 6000, [[honest, 300]]);
  report('Load, honest contributors', r);
  console.log(`  ${(r.requests / r.total).toFixed(2)} requests per result`);
});
await step('random', async () => report('20% give random answers', await crowd(`stress-random-${run}`, 3000, [[honest, 80], [random, 20]])));
await step('patient', async () => report('20% earn trust, then cheat', await crowd(`stress-patient-${run}`, 6000, [[honest, 40], [patient, 10]])));
await step('collusion', async () => report('20% are one person giving the same false answer', await crowd(`stress-collusion-${run}`, 3000, [[honest, 80], [colluding, 20]])));
await step('takeover', async () => report('75% are one person giving the same false answer', await crowd(`stress-takeover-${run}`, 1000, [[honest, 10], [colluding, 30]])));
await step('flood', flood);
await step('emergency', emergency);
console.log(`Server errors: ${serverErrors}`);
