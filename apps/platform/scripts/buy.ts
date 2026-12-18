// Buyer command line (SPEC §8.1): make a signing key, sign an order, send it, follow it.
//
//   node buy.ts key [label]                    writes pagewatt-buyer-key-<kid>.json (keep it secret) and prints
//                                              the public "x" to register in the dashboard (Buy compute, Signing keys)
//   node buy.ts order <order.json> <key.json>  fills in kid and created, signs the exact text, sends it
//   node buy.ts status <order id>              state, spend and progress
//
// order.json: {"v": 1, "job": {…job spec, source {type: "urls", urls: [...]}}, "inputs": [{"ref": "https://…", "input": "…"}],
//              "bid": {"usdPerUnit": 0.02, "budgetUsd": 5, "deadline": "2027-01-31T00:00:00Z"}}
// API: PAGEWATT_API (default https://api.pagewatt.com).

import { readFileSync, writeFileSync } from 'node:fs';
import { keyId, newBuyerKey, signOrder, type BuyOrder } from '../../../packages/spec/src/index.ts';

const api = (process.env.PAGEWATT_API ?? 'https://api.pagewatt.com').replace(/\/$/, '');
const [cmd, a, b] = process.argv.slice(2);

if (cmd === 'key') {
  const { privateJwk, publicJwk } = await newBuyerKey();
  const kid = await keyId(publicJwk.x!);
  const file = `pagewatt-buyer-key-${kid}.json`;
  writeFileSync(file, JSON.stringify({ kid, label: a ?? 'key', note: 'PageWatt buyer signing key. Keep it secret: it places orders in your name.', privateJwk }, null, 2) + '\n', { mode: 0o600 });
  console.log(`Wrote ${file} (secret).\nRegister this public key in the dashboard (Buy compute → Signing keys → Register a key you made yourself):\n  ${publicJwk.x}`);
} else if (cmd === 'order' && a && b) {
  const key = JSON.parse(readFileSync(b, 'utf8')) as { kid?: string; privateJwk: JsonWebKey };
  const order = { ...JSON.parse(readFileSync(a, 'utf8')), kid: key.kid ?? await keyId(key.privateJwk.x!), created: new Date().toISOString() } as BuyOrder;
  const signed = await signOrder(order, key.privateJwk);
  const r = await fetch(`${api}/v1/buy/orders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(signed) });
  console.log(r.status, JSON.stringify(await r.json(), null, 2));
} else if (cmd === 'status' && a) {
  const r = await fetch(`${api}/v1/buy/orders/${a}`);
  const o = await r.json() as any;
  if (!r.ok) { console.log(r.status, o); process.exit(1); }
  console.log(`${o.name}: ${o.state}${o.bid ? ` (${o.bid.state})` : ''} · ${o.job.status?.done ?? 0}/${o.job.status?.tasks ?? '?'} tasks · spent $${o.bid?.spentUsd ?? 0} of $${o.budgetUsd} · ${o.receipts.length} receipts\nresults: ${api}${o.job.results}`);
} else {
  console.log('Usage: node buy.ts key [label] | order <order.json> <key.json> | status <order id>');
}
