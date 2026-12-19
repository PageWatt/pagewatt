// Privacy levels in the queue (SPEC §6.5): the lease filter, private-fleet data rules, fragmented inputs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { JobSpec, LeaseRequest } from '@pagewatt/spec';
import { decryptResult, decryptText, encryptResult, encryptText, generateDeviceKeys, newDataKey, unwrap, wrapFor } from '@pagewatt/fleet/crypto';
import { fragmentDocs, restore } from '@pagewatt/fragment';
import { Queue, type Sql } from '../src/queue.ts';

const embed = (): JobSpec => JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples/embed-minilm.job.json'), 'utf8'));
const summarize = (): JobSpec => ({ ...embed(), name: 'notes', task: 'text2text-generation', preset: undefined, output: { kind: 'text' } });

function memory() {
  const db = new DatabaseSync(':memory:');
  const sql: Sql = { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
  /** Every text value stored anywhere in the queue's database. */
  const dump = () => (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>)
    .flatMap(t => db.prepare(`SELECT * FROM ${t.name}`).all().map(r => JSON.stringify(r))).join('\n');
  return { sql, dump };
}
const device = (contributor: string): LeaseRequest => ({ site: 'fleet', contributor, device: { backends: ['webgpu'], cap: 30, memoryGB: 8, shaderF16: true } });
/** Leases and answers until the queue has nothing left for this device. Returns tasks accepted. */
async function drain(q: Queue, who: string, org: string | null, answer: (input: string) => Promise<unknown> | unknown): Promise<number> {
  let n = 0;
  for (let i = 0; i < 50; i++) {
    const l = q.lease(device(who), undefined, org);
    if (l.lease === null) return n;
    const results = await Promise.all(l.tasks.map(async t => ({ id: t.id, output: await answer(t.input) })));
    n += q.submit({ site: 'fleet', lease: l.lease, contributor: who, busySeconds: 1, results }).accepted;
  }
  return n;
}
const fleetSpec = (data: 'e2e' | 'hybrid'): JobSpec => ({
  ...summarize(), privacy: 'private-fleet', visibility: 'org-private', modes: ['own'], source: { type: 'upload', object: 'private' },
  fleet: data === 'e2e' ? { data } : { data, results_url: 'https://intranet.example/pagewatt/results' }
});

describe('private fleet: lease filter', () => {
  it('leases private work only to devices proven to be in the same organization', async () => {
    const { sql } = memory();
    const q = new Queue(sql, () => 1e6, () => 0.5, 0);
    q.setFleetOrg('org-a');
    const key = await newDataKey();
    const r = await q.createJob({ spec: fleetSpec('e2e'), inputs: [{ ref: 'a1', input: await encryptText(key, 1, 'Board minutes') }] });
    expect('id' in r).toBe(true);
    expect(q.lease(device('anonymous-visitor-key')).lease).toBeNull();                 // a visitor (no token)
    expect(q.lease(device('other-org-member-key'), undefined, 'org-b').lease).toBeNull(); // another organization
    expect(q.lease(device('market-visitor-key-1'), { via: 'some-site', mode: 'exchange' }, 'org-a').lease).toBeNull(); // outside work, even with a token
    expect(q.lease(device('member-device-key-1'), undefined, 'org-a').lease).not.toBeNull();
  });
  it('a site queue refuses private-fleet jobs, and a fleet queue refuses open ones', async () => {
    const site = new Queue(memory().sql);
    expect(await site.createJob({ spec: fleetSpec('e2e'), inputs: [{ ref: 'x', input: 'pwenc:v1:1:QUJD' }] })).toHaveProperty('errors');
    const fleet = new Queue(memory().sql); fleet.setFleetOrg('org-a');
    expect(await fleet.createJob({ spec: embed(), inputs: [{ ref: 'x', input: 'public text' }] })).toHaveProperty('errors');
  });
});

describe('private fleet, mode 1 (hosted, end-to-end encrypted)', () => {
  it('the platform never receives or stores plaintext, and the organization reads its results', async () => {
    const { sql, dump } = memory();
    const q = new Queue(sql, () => 1e6, () => 0.5, 0);
    q.setFleetOrg('org-a');
    // In the admin's browser: the organization key, wrapped for a member's device. The platform keeps only `wrapped`.
    const dev = await generateDeviceKeys();
    const orgKey = await newDataKey();
    const wrapped = await wrapFor(orgKey, dev.publicJwk, 1);
    // Customer side: inputs encrypted before they are sent.
    const secrets = ['Salary review: Jane Roe gets 81,500 EUR', 'Merger code name BLUE HERON with Acme Corp'];
    const inputs = await Promise.all(secrets.map(async (s, i) => ({ ref: `doc${i}`, input: await encryptText(orgKey, 1, s) })));
    expect('id' in await q.createJob({ spec: fleetSpec('e2e'), inputs })).toBe(true);
    expect(await q.createJob({ spec: fleetSpec('e2e'), inputs: [{ ref: 'x', input: secrets[0]! }] })).toHaveProperty('errors'); // plaintext refused

    // The member's device: unwrap, decrypt, run, encrypt the result back.
    const deviceKey = await unwrap(wrapped, dev.privateKey);
    const l = q.lease(device('member-device-key-1'), undefined, 'org-a');
    if (l.lease === null) throw new Error('no lease');
    // A device that tries to submit plaintext is refused.
    expect(q.submit({ site: 'fleet', lease: l.lease, contributor: 'member-device-key-1', busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: 'Jane Roe' })) }).accepted).toBe(0);
    expect(await drain(q, 'member-device-key-1', 'org-a', async input => encryptResult(deviceKey, 1, `SUMMARY OF ${await decryptText(deviceKey, input)}`))).toBe(2);

    const stored = dump().replace(/pwenc:v1:[\w:+/=]+/g, 'pwenc'); // random ciphertext can spell a short name by chance
    for (const s of ['Jane', 'Roe', '81,500', 'HERON', 'Acme', 'SUMMARY']) expect(stored).not.toContain(s);
    // The organization decrypts its results with its own key.
    const out = q.results(q.jobs()[0]!.id);
    const read = await Promise.all(out.map(r => decryptResult(orgKey, r.output as { enc: string })));
    expect(read).toEqual(secrets.map(s => `SUMMARY OF ${s}`));
  });

  it('opt-in duplicate check: doubled tasks run on two devices, both ciphertexts kept for the organization to compare', async () => {
    const { sql } = memory();
    const q = new Queue(sql, () => 1e6, () => 0.05, 0); // random 0.05 < duplicate_check 0.1: every task doubled
    q.setFleetOrg('org-a');
    const orgKey = await newDataKey();
    const spec = { ...fleetSpec('e2e'), fleet: { data: 'e2e' as const, duplicate_check: 0.1 } };
    const inputs = await Promise.all(['alpha', 'beta'].map(async (s, i) => ({ ref: `doc${i}`, input: await encryptText(orgKey, 1, s) })));
    const r = await q.createJob({ spec, inputs });
    if (!('id' in r)) throw new Error(r.errors.join());
    const run = (tag: string) => async (input: string) => encryptResult(orgKey, 1, `${tag}${(await decryptText(orgKey, input)).toUpperCase()}`);
    await drain(q, 'member-device-key-1', 'org-a', run(''));
    expect(q.status(r.id)!.done).toBe(0);              // one device alone: doubled tasks wait for a second one
    expect(q.fleetDuplicates(r.id)).toEqual([]);
    await drain(q, 'member-device-key-2', 'org-a', run('x')); // a second device that answers differently
    expect(q.status(r.id)!.done).toBe(2);
    const dups = q.fleetDuplicates(r.id);
    expect(dups).toHaveLength(2);
    const opened = await Promise.all(dups.map(d => Promise.all(d.outputs.map(o => decryptResult(orgKey, o as { enc: string })))));
    expect(opened).toEqual([['ALPHA', 'xALPHA'], ['BETA', 'xBETA']]); // the dashboard sees the disagreement
    // Only e2e jobs, and a share from 0 to 0.5.
    expect(await q.createJob({ spec: { ...fleetSpec('hybrid'), fleet: { data: 'hybrid', results_url: 'https://intranet.example/r', duplicate_check: 0.1 } }, inputs: [{ ref: 'u', input: 'https://intranet.example/a' }] })).toHaveProperty('errors');
    expect(await q.createJob({ spec: { ...spec, fleet: { data: 'e2e', duplicate_check: 0.9 } }, inputs })).toHaveProperty('errors');
  });
});

describe('private fleet, mode 2 (hybrid)', () => {
  it('tasks carry only URLs and the platform only receives acknowledgments', async () => {
    const { sql, dump } = memory();
    const q = new Queue(sql, () => 1e6, () => 0.5, 0);
    q.setFleetOrg('org-a');
    const urls = ['https://intranet.example/hr/review-17.txt', 'https://files.example/presigned/abc?sig=1'];
    expect('id' in await q.createJob({ spec: fleetSpec('hybrid'), inputs: urls.map((u, i) => ({ ref: `r${i}`, input: u })) })).toBe(true);
    expect(await q.createJob({ spec: fleetSpec('hybrid'), inputs: [{ ref: 'x', input: 'the actual review text' }] })).toHaveProperty('errors');

    // The device fetches inside the network and posts results to the organization's endpoint (simulated here).
    const intranet = new Map(urls.map(u => [u, `Private content behind ${u}: Jane Roe underperformed`]));
    const posted: unknown[] = [];
    const l = q.lease(device('member-device-key-2'), undefined, 'org-a');
    if (l.lease === null) throw new Error('no lease');
    // Content in a result is refused.
    expect(q.submit({ site: 'fleet', lease: l.lease, contributor: 'member-device-key-2', busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: { ack: true, text: 'Jane Roe' } })) }).accepted).toBe(0);
    expect(await drain(q, 'member-device-key-2', 'org-a', input => { posted.push({ output: `summary of ${intranet.get(input)}` }); return { ack: true }; })).toBe(2);
    expect(posted).toHaveLength(2);
    const stored = dump();
    expect(stored).not.toContain('Jane');
    expect(stored).not.toContain('Private content');
    expect(q.status(q.jobs()[0]!.id)!.done).toBe(2);
  });
});

describe('fragmented', () => {
  const frag = (): JobSpec => ({ ...summarize(), privacy: 'fragmented', visibility: 'pseudonymized', source: { type: 'upload', object: 'fragments' }, fragment: { format: 'pagewatt/pseudo@1', max_chars: 300 } });
  it('runs on any visitor, stores only pseudonymized fragments, and restores on the customer side', async () => {
    const { sql, dump } = memory();
    const q = new Queue(sql, () => 1e6, () => 0.5, 0);
    const docs = [
      { id: 'mail-1', text: 'Dear Mr Thomas Bernard, your order 48213 ships Monday. Call +33 6 12 34 56 78 with questions.' },
      { id: 'mail-2', text: 'Laura Chen from Northwind Holdings asked for the invoice. Write to l.chen@northwind.example.' }
    ];
    const { inputs, key } = fragmentDocs(docs, { maxChars: 300 });
    expect('id' in await q.createJob({ spec: frag(), inputs })).toBe(true);
    expect(await q.createJob({ spec: frag(), inputs: [{ ref: 'x', input: 'write to jane@example.org' }] })).toHaveProperty('errors');
    expect(await drain(q, 'any-visitor-key-123', null, input => input.toUpperCase().replace(/\[([A-Z]+)_(\d+)\]/g, '[$1_$2]'))).toBe(inputs.length);
    for (const s of ['Bernard', '48213', '12 34', 'Laura', 'Northwind', 'l.chen']) expect(dump()).not.toContain(s);
    const back = restore(key, q.results(q.jobs()[0]!.id).map(r => ({ ref: r.ref, output: r.output })));
    expect(back[0]!.text).toContain('Thomas Bernard');
    expect(back[1]!.text).toContain('l.chen@northwind.example');
  });
});
