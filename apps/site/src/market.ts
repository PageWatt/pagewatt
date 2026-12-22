// pagewatt.com/market/: the live market for anyone, signed in or not. Reads the public GET /v1/market
// (aggregated book, clearing prices, trades; no identities) and draws the same charts as the dashboard.
import '@pagewatt/design/market-charts.css';
import { auctionStrip, bookChart, liveStatus, marketCharts, priceMove } from '@pagewatt/design/market-charts';

const API = 'https://api.pagewatt.com';
const $ = <T extends Element = HTMLElement>(s: string, root: ParentNode = document) => root.querySelector<T>(s);
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const usd = (n: number, d = 3) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: d })}`;

interface Market {
  interval: number; fee: number; usdPerReferenceHour: number | null;
  last24h: { referenceHours: number; usd: number };
  markets: Array<{ market: string; task: string; model: string; unit: string; usdPerUnit: number | null; bids: number }>;
  book: { bids: Array<{ market: string; usdPerHour: number; orders: number; standing?: number }>; asks: Array<{ usdPerHour: number; sellers: number; forecastSeconds?: number }> };
  latest?: Array<{ at: number; market: string; referenceSeconds: number; usd: number; usdPerHour: number; standing: boolean; by: 'computer' | 'site' }>;
  places?: Array<{ name: string; url: string; usdPerHour: number; auto?: boolean }>;
  trades?: Array<{ hour: number; market: string; referenceSeconds: number; usd: number; usdPerHour: number }>;
  recent?: Array<{ interval: number; usdPerHour: number | null; tradedSeconds: number; demandSeconds: number; supplySeconds: number }>;
}

/** The previous reading: what moved or is new since is marked. */
let before: Market | null = null, move = '';

/** Time since, in the largest unit that fits. */
function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86_400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86_400)} d ago`;
}

function set(name: string, html: string) { document.querySelectorAll(`[data-f="${name}"]`).forEach(e => { e.innerHTML = html; }); }

function render(m: Market) {
  const task = (id: string) => esc(m.markets.find(x => x.market === id)?.task ?? id.split('@')[0]);
  set('interval', String(m.interval));
  set('price', m.usdPerReferenceHour === null ? '<span class="muted">No trade yet</span>' : usd(m.usdPerReferenceHour, 4) + (move = priceMove(before?.usdPerReferenceHour, m.usdPerReferenceHour) || move));
  set('traded', usd(m.last24h.usd, 4));
  set('hours', m.last24h.referenceHours.toLocaleString('en-US', { maximumFractionDigits: 3 }));
  set('bids', String(m.markets.reduce((s, x) => s + x.bids, 0)));
  const open = m.markets.reduce((s, x) => s + x.bids, 0), n = new Set(m.markets.map(x => x.model)).size, last = m.latest?.[0];
  set('bidsnote', open ? `${open === 1 ? 'Order' : 'Orders'} waiting for capacity, for ${n} ${n === 1 ? 'model' : 'models'}.` : 'No order is waiting for capacity.');
  set('last', last ? ago(Date.now() - last.at) : '<span class="muted">None yet</span>');
  set('lastnote', last ? `Latest batch of tasks accepted: ${task(last.market)}, by ${last.by === 'computer' ? 'a connected computer' : 'a reader of a site'}.` : 'Latest batch of tasks accepted.');
  set('fee', `${(m.fee * 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`);

  // One row per task and model: prompts that differ are separate markets with the same price per unit.
  const rows = new Map<string, Market['markets'][number]>();
  for (const x of m.markets) { const k = `${x.task} ${x.model} ${x.unit}`, r = rows.get(k); if (r) r.bids += x.bids; else rows.set(k, { ...x }); }
  $('[data-markets]')!.innerHTML = [...rows.values()].map(x => `<tr><td>${esc(x.task)}</td><td><code>${esc(x.model)}</code></td>
    <td class="num">${x.usdPerUnit === null ? '–' : `${usd(x.usdPerUnit, 4)} per ${esc(x.unit)}`}</td><td class="num">${x.bids}</td></tr>`).join('')
    || '<tr><td colspan="4" class="muted">No market is open.</td></tr>';

  const { bids, asks } = m.book;
  const bestBid = Math.max(0, ...bids.map(b => b.usdPerHour)), bestAsk = Math.min(Infinity, ...asks.map(a => a.usdPerHour));
  const waiting = bids.length > 0 && asks.length > 0 && bestBid >= bestAsk && asks.every(a => !a.forecastSeconds);
  const auctions = $('[data-auctions]');
  if (auctions && !auctions.querySelector('.slot:hover')) auctions.innerHTML = auctionStrip(m.recent ?? [], m.interval);
  if (!$('[data-book] .slot:hover')) $('[data-book]')!.innerHTML = bookChart(bids, asks, m.usdPerReferenceHour)
    + (waiting ? `<p class="market__note"><b>No trade is taking place at present.</b> The prices are compatible, since a buyer offers up to ${usd(bestBid)} and a site sells from ${usd(bestAsk)}. A trade also requires capacity online, from a reader of a selling site or a computer of a selling organization. None is lending at the moment.</p>` : '');

  $('[data-places]')!.innerHTML = (m.places ?? []).map(p => {
    const open = [...new Set(bids.filter(b => b.usdPerHour >= p.usdPerHour).map(b => task(b.market)))];
    return `<tr><td>${esc(p.name)}</td><td class="num">${usd(p.usdPerHour)}${p.auto ? ' <span class="muted" title="Automatic price: it follows the market">auto</span>' : ''}</td><td>${open.join(', ') || '<span class="muted">None at present</span>'}</td><td><a href="${esc(p.url)}" target="_blank" rel="noopener">Open the page</a></td></tr>`;
  }).join('') || '<tr><td colspan="4" class="muted">No page is selling at present.</td></tr>';
  const seen = before?.latest?.[0]?.at ?? Infinity;
  $('[data-latest]')!.innerHTML = (m.latest ?? []).slice(0, 15).map(f => `<tr${f.at > seen ? ' class="fresh"' : ''}><td>${new Date(f.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td><td>${task(f.market)}</td>
    <td>${f.by === 'computer' ? 'A connected computer' : 'A reader of a site'}</td><td class="num">${f.referenceSeconds.toFixed(1)} s</td><td class="num">${usd(f.usdPerHour)}</td><td class="num">${usd(f.usd, 6)}</td></tr>`).join('')
    || '<tr><td colspan="6" class="muted">No work has been completed recently.</td></tr>';

  const trades = (m.trades ?? []).slice().sort((a, b) => b.hour - a.hour).slice(0, 20);
  $('[data-trades]')!.innerHTML = trades.map(t => `<tr><td>${new Date(t.hour).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
    <td>${task(t.market)}</td><td class="num">${t.referenceSeconds.toFixed(1)} s</td><td class="num">${usd(t.usd, 6)}</td><td class="num">${usd(t.usdPerHour)}</td></tr>`).join('')
    || '<tr><td colspan="5" class="muted">No trades have been recorded. Trades take place when bids are open and readers of selling sites are lending.</td></tr>';
  before = m;
}

export async function start() {
  const el = $('[data-market-status]');
  if (el) el.classList.add('live-status');
  const status = el ? liveStatus(el) : null;
  marketCharts($('[data-charts]')!, async range => {
    const r = await fetch(`${API}/v1/market/history?range=${range}`);
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  });
  const load = async () => {
    try {
      const r = await fetch(`${API}/v1/market`, { cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      render(await r.json());
      status?.ok();
    } catch {
      status?.fail();
    }
  };
  await load();
  setInterval(() => { if (!document.hidden) void load(); }, 10_000);
}
