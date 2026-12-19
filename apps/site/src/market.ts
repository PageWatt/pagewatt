// pagewatt.com/market/: the live market for anyone, signed in or not. Reads the public GET /v1/market
// (aggregated book, clearing prices, trades; no identities) and draws the same charts as the dashboard.
import '@pagewatt/design/market-charts.css';
import { bookChart, priceChart } from '@pagewatt/design/market-charts';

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
  places?: Array<{ name: string; url: string; usdPerHour: number }>;
  trades?: Array<{ hour: number; market: string; referenceSeconds: number; usd: number; usdPerHour: number }>;
}

function set(name: string, html: string) { document.querySelectorAll(`[data-f="${name}"]`).forEach(e => { e.innerHTML = html; }); }

function render(m: Market) {
  const task = (id: string) => esc(m.markets.find(x => x.market === id)?.task ?? id.split('@')[0]);
  set('interval', String(m.interval));
  set('price', m.usdPerReferenceHour === null ? '<span class="muted">No trade yet</span>' : usd(m.usdPerReferenceHour, 4));
  set('traded', usd(m.last24h.usd, 4));
  set('hours', m.last24h.referenceHours.toLocaleString('en-US', { maximumFractionDigits: 3 }));
  set('bids', String(m.markets.reduce((s, x) => s + x.bids, 0)));
  const open = m.markets.reduce((s, x) => s + x.bids, 0), house = m.book.bids.reduce((s, b) => s + (b.standing ?? 0), 0), n = m.markets.length;
  set('bidsnote', !open ? 'No order is waiting for capacity.'
    : `${open === 1 ? 'Order' : 'Orders'} waiting for capacity, in ${n} ${n === 1 ? 'market' : 'markets'}.${house ? ` ${house === open ? (open === 1 ? 'It is a standing order' : 'All are standing orders') : `${house} of them ${house === 1 ? 'is a standing order' : 'are standing orders'}`} of PageWatt, reserved for its own sites and computers.` : ''}`);
  set('fee', `${(m.fee * 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`);

  $('[data-price]')!.innerHTML = priceChart(m.trades ?? []);
  $('[data-markets]')!.innerHTML = m.markets.map(x => `<tr><td>${esc(x.task)}</td><td><code>${esc(x.model)}</code></td>
    <td class="num">${x.usdPerUnit === null ? '–' : `${usd(x.usdPerUnit, 4)} per ${esc(x.unit)}`}</td><td class="num">${x.bids}</td></tr>`).join('')
    || '<tr><td colspan="4" class="muted">No market is open.</td></tr>';

  const { bids, asks } = m.book;
  const bestBid = Math.max(0, ...bids.map(b => b.usdPerHour)), bestAsk = Math.min(Infinity, ...asks.map(a => a.usdPerHour));
  const waiting = bids.length > 0 && asks.length > 0 && bestBid >= bestAsk && asks.every(a => !a.forecastSeconds);
  $('[data-book]')!.innerHTML = bookChart(bids, asks)
    + (waiting ? `<p class="market__note"><b>No trade is taking place at present.</b> The prices are compatible, since a buyer offers up to ${usd(bestBid)} and a site sells from ${usd(bestAsk)}. A trade also requires capacity online, from a reader of a selling site or a computer of a selling organization. None is lending at the moment.</p>` : '');

  $('[data-places]')!.innerHTML = (m.places ?? []).map(p => {
    const open = [...new Set(bids.filter(b => b.usdPerHour >= p.usdPerHour).map(b => task(b.market)))];
    return `<tr><td>${esc(p.name)}</td><td class="num">${usd(p.usdPerHour)}</td><td>${open.join(', ') || '<span class="muted">None at present</span>'}</td><td><a href="${esc(p.url)}" target="_blank" rel="noopener">Open the page</a></td></tr>`;
  }).join('') || '<tr><td colspan="4" class="muted">No page is selling at present.</td></tr>';
  $('[data-latest]')!.innerHTML = (m.latest ?? []).slice(0, 15).map(f => `<tr><td>${new Date(f.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td><td>${task(f.market)}</td>
    <td>${f.by === 'computer' ? 'A connected computer' : 'A reader of a site'}</td><td class="num">${f.referenceSeconds.toFixed(1)} s</td><td class="num">${usd(f.usdPerHour)}</td><td class="num">${usd(f.usd, 6)}${f.standing ? ' <span class="muted">(not paid)</span>' : ''}</td></tr>`).join('')
    || '<tr><td colspan="6" class="muted">No work has been completed recently.</td></tr>';

  const trades = (m.trades ?? []).slice().sort((a, b) => b.hour - a.hour).slice(0, 20);
  $('[data-trades]')!.innerHTML = trades.map(t => `<tr><td>${new Date(t.hour).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
    <td>${task(t.market)}</td><td class="num">${t.referenceSeconds.toFixed(1)} s</td><td class="num">${usd(t.usd, 6)}</td><td class="num">${usd(t.usdPerHour)}</td></tr>`).join('')
    || '<tr><td colspan="5" class="muted">No trades have been recorded. Trades take place when bids are open and readers of selling sites are lending.</td></tr>';
}

export async function start() {
  const status = $('[data-market-status]');
  const load = async () => {
    try {
      const r = await fetch(`${API}/v1/market`, { cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      render(await r.json());
      if (status) status.textContent = `Live from api.pagewatt.com, ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`;
    } catch {
      if (status) status.textContent = 'api.pagewatt.com did not answer. Try again in a minute.';
    }
  };
  await load();
  setInterval(() => { if (!document.hidden) void load(); }, 10_000);
}
