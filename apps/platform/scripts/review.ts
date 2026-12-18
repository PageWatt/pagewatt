// Admin review queue and kill switches (SPEC §8.1), until the admin console (M6).
//
//   node review.ts [prod|dev] list                     orders waiting for review, with checks and samples
//   node review.ts [prod|dev] approve <order> [note]   places its bid: the job starts
//   node review.ts [prod|dev] reject <order> <note>    the buyer sees the note
//   node review.ts [prod|dev] kill <order> [note]      stops a live order at once (bid and job)
//   node review.ts [prod|dev] buyers                   all buyers
//   node review.ts [prod|dev] trust|untrust|block <owner id>   block also kills all their open orders
//
// Reads ADMIN_TOKEN from apps/platform/.prod.vars (or .dev.vars) without printing it.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [env = 'prod', cmd = 'list', id, ...rest] = process.argv.slice(2);
const api = env === 'prod' ? 'https://api.pagewatt.com' : 'http://localhost:8787';
const token = readFileSync(join(import.meta.dirname, '..', env === 'prod' ? '.prod.vars' : '.dev.vars'), 'utf8').match(/ADMIN_TOKEN=(.+)/)![1]!.trim();
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${api}/v1${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const out = await r.json() as any;
  if (!r.ok) { console.log(r.status, out.error ?? out); process.exit(1); }
  return out;
};
const note = rest.join(' ') || undefined;

if (cmd === 'list') {
  const { orders } = await call('GET', '/admin/review');
  if (!orders.length) console.log('Nothing to review.');
  for (const o of orders) {
    console.log(`\n${o.id}  ${o.name}  by ${o.buyer.name} <${o.buyer.email}> (${o.buyer.state}, owner ${o.buyer.owner})`);
    console.log(`  ${o.inputs} inputs · up to $${o.usdPerHour}/ref hour · budget $${o.budgetUsd} · ${o.market}`);
    for (const f of o.flags) console.log(`  FLAG: ${f}`);
    for (const p of o.checks.pages) console.log(`  page ${p.url}: ${p.status ?? 'no answer'}, text found: ${p.textFound ?? '-'}`);
    for (const s of o.sample) console.log(`  - ${s.ref}\n    ${s.input.slice(0, 160).replace(/\s+/g, ' ')}`);
  }
} else if (cmd === 'approve' || cmd === 'reject' || cmd === 'kill') {
  if (!id || (cmd === 'reject' && !note)) throw new Error(`Usage: ${cmd} <order id>${cmd === 'reject' ? ' <note>' : ' [note]'}`);
  console.log(await call('POST', `/admin/orders/${id}/${cmd}`, { note }));
} else if (cmd === 'buyers') {
  for (const b of (await call('GET', '/admin/buyers')).buyers) console.log(`${b.owner}  ${b.state.padEnd(8)} ${b.name} <${b.email}>`);
} else if (cmd === 'trust' || cmd === 'untrust' || cmd === 'block') {
  if (!id) throw new Error(`Usage: ${cmd} <owner id>`);
  console.log(await call('PUT', `/admin/buyers/${id}`, { state: cmd === 'trust' ? 'trusted' : cmd === 'block' ? 'blocked' : 'new' }));
} else console.log('Usage: node review.ts [prod|dev] list | approve | reject | kill | buyers | trust | untrust | block');
