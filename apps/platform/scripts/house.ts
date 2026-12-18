// House orders (src/house.ts): the platform owner's standing bid and ask, so the public market book is never empty.
//
//   node scripts/house.ts [prod|dev] status                  house bids, asks, and the public book
//   node scripts/house.ts [prod|dev] place [options]         sets the ask, then places the bid (skipped if one is open on that site)
//       --ask-site demo-pagewatt-com   --reserve 0.05     selling site and its reserve (USD per reference hour)
//       --bid-site tales-pagewatt-com  --price 0.10       the bid's site (its job is paid for) and price per reference hour
//       --daily 1                      daily budget (USD), renewed each UTC day
//       --job <id>                     a running or finished open job (default: the site's latest search index)
//       --org <id>                     who pays (default: the organization that owns the bid's site)
//   node scripts/house.ts [prod|dev] cancel [bid id|all] [--asks]   cancels house bids (all by default); --asks also stops selling
//
// Reads ADMIN_TOKEN from apps/platform/.prod.vars (or .dev.vars) without printing it.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const env = args[0] === 'dev' || args[0] === 'prod' ? args.shift()! : 'prod';
const cmd = args.shift() ?? 'status';
const opt = (name: string, def?: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const api = env === 'prod' ? 'https://api.pagewatt.com' : 'http://localhost:8787';
const token = readFileSync(join(import.meta.dirname, '..', env === 'prod' ? '.prod.vars' : '.dev.vars'), 'utf8').match(/ADMIN_TOKEN=(.+)/)![1]!.trim();
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${api}/v1${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const out = await r.json() as any;
  if (!r.ok) { console.log(`${method} ${path}: ${r.status}`, out.error ?? out); process.exit(1); }
  return out;
};

async function status() {
  const h = await call('GET', '/admin/house');
  console.log('House bids:');
  if (!h.bids.length) console.log('  none');
  for (const b of h.bids) {
    console.log(`  ${b.id}  ${b.site}  ${b.task} · ${b.model}  $${b.usdPerHour}/ref h  today $${b.today.spentUsd.toFixed(4)} of $${b.dailyUsd}  payer ${b.payer.name ?? ''} (${b.payer.org})`);
    console.log(`    round ${b.job}${b.round ? `: ${b.round.state}, ${b.round.done}/${b.round.tasks} tasks` : ''} (from job ${b.template})`);
    if (b.warning) console.log(`    WARNING: ${b.warning}`);
  }
  console.log('Asks (selling sites):');
  if (!h.asks.length) console.log('  none');
  for (const a of h.asks) console.log(`  ${a.site}  $${a.usdPerHour}/ref h`);
  const m = await (await fetch(`${api}/v1/market`)).json() as any;
  console.log(`Public book: ${m.book.bids.length} bid level(s), ${m.book.asks.length} ask level(s); last price ${m.usdPerReferenceHour === null ? 'none yet' : `$${m.usdPerReferenceHour}/ref h`}; last 24 h $${m.last24h.usd} for ${m.last24h.referenceHours.toFixed(4)} ref h; ${m.trades?.length ?? 0} trade hour(s).`);
  console.log(h.howToTrade);
}

if (cmd === 'status') await status();
else if (cmd === 'place') {
  const askSite = opt('ask-site', 'demo-pagewatt-com')!, bidSite = opt('bid-site', 'tales-pagewatt-com')!;
  if (askSite === bidSite) throw new Error('The ask and the bid must be on different sites: a site never sells to its own bid.');
  console.log(await call('PUT', `/admin/house/asks/${askSite}`, { usdPerHour: Number(opt('reserve', '0.05')), note: 'house ask (scripts/house.ts)' }));
  const open = (await call('GET', '/admin/house')).bids.find((b: any) => b.site === bidSite);
  if (open) console.log(`A house bid is already open on ${bidSite} (${open.id}): not placing another. Cancel it first to change it.`);
  else console.log(await call('POST', '/admin/house/bids', {
    site: bidSite, job: opt('job'), org: opt('org'), usdPerHour: Number(opt('price', '0.10')), dailyUsd: Number(opt('daily', '1')), note: 'house bid (scripts/house.ts)'
  }));
  await status();
} else if (cmd === 'cancel') {
  const which = args[0] && !args[0].startsWith('--') ? args[0] : 'all';
  const h = await call('GET', '/admin/house');
  for (const b of h.bids) if (which === 'all' || b.id === which) { await call('DELETE', `/admin/house/bids/${b.id}`, { note: 'scripts/house.ts cancel' }); console.log(`cancelled bid ${b.id}`); }
  if (args.includes('--asks')) for (const a of h.asks) { await call('PUT', `/admin/house/asks/${a.site}`, { usdPerHour: null, note: 'scripts/house.ts cancel --asks' }); console.log(`${a.site} stopped selling`); }
  await status();
} else throw new Error('Usage: node scripts/house.ts [prod|dev] status | place [--ask-site s --reserve 0.05 --bid-site s --price 0.10 --daily 1 --job id --org id] | cancel [bid|all] [--asks]');
