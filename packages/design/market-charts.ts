// Market page charts: the clearing price over the last 7 days (hourly), and the order book as a price
// ladder (bids on the left, asks on the right). Plain SVG/HTML, colors from the design tokens; each chart
// has a hover/focus tooltip and a table view.

const usd = (n: number, d = 3) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: d })}`;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

interface Trade { hour: number; usdPerHour: number; referenceSeconds: number; usd: number }

/** A round axis top: 1, 2, 2.5 or 5 times a power of ten, at least `max`. */
function niceTop(max: number): number {
  if (max <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  return [1, 2, 2.5, 5, 10].map(m => m * p).find(v => v >= max * 1.1) ?? 10 * p;
}

/** Last price over time: one point per hour that traded, joined by a line, over the last 7 days. */
export function priceChart(trades: Trade[], now = Date.now()): string {
  const from = now - 7 * 86400_000;
  const pts = trades.filter(t => t.hour >= from && t.usdPerHour > 0).sort((a, b) => a.hour - b.hour);
  if (!pts.length) return '<p class="muted small">No trade in the last 7 days yet: the chart fills in as readers of selling sites lend while bids are open.</p>';
  // The plot area is stretched to the box (lines only, non-scaling strokes); every label is plain HTML text
  // placed in percent of that area, so nothing is distorted at any width.
  const top = niceTop(Math.max(...pts.map(p => p.usdPerHour)));
  const fx = (t: number) => (t - from) / (now - from) * 100;
  const fy = (v: number) => (1 - v / top) * 100;
  const ticks = [0, top / 2, top];
  const days = Array.from({ length: 8 }, (_, i) => from + i * 86400_000);
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${fx(p.hour).toFixed(2)},${fy(p.usdPerHour).toFixed(2)}`).join(' ');
  const last = pts.at(-1)!;
  const day = (d: number) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  return `<figure class="chart" aria-label="Clearing price per reference hour, last 7 days">
    <div class="chart-y" aria-hidden="true">${ticks.map(v => `<span style="top:${fy(v)}%">${usd(v, 2)}</span>`).join('')}</div>
    <div class="chart-plot">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        ${ticks.map(v => `<line x1="0" x2="100" y1="${fy(v)}" y2="${fy(v)}" class="grid"/>`).join('')}
        ${pts.length > 1 ? `<path d="${path}" class="line"/>` : ''}
        <line x1="${fx(last.hour).toFixed(2)}" x2="100" y1="${fy(last.usdPerHour).toFixed(2)}" y2="${fy(last.usdPerHour).toFixed(2)}" class="proj"/>
      </svg>
      ${pts.map(p => `<button type="button" class="dot" style="left:${fx(p.hour).toFixed(2)}%;top:${fy(p.usdPerHour).toFixed(2)}%"
      aria-label="${esc(new Date(p.hour).toLocaleString())}: ${usd(p.usdPerHour)} per reference hour"><span class="tip"><b>${esc(new Date(p.hour).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}</b>${usd(p.usdPerHour)} per reference hour<br><small>${p.referenceSeconds.toFixed(1)} s of work · ${usd(p.usd, 6)} paid</small></span></button>`).join('')}
    </div>
    <div class="chart-x" aria-hidden="true">${days.filter((_, i) => i % 2 === 1 || i === 7).map(d => `<span style="left:${fx(d)}%"${d === days[7] ? ' class="end"' : ''}>${day(d)}</span>`).join('')}</div>
    <figcaption class="small muted">Last: <b>${usd(last.usdPerHour)}</b> per reference hour. One point per hour that traded (average price paid that hour); the dotted line carries the last price to now.</figcaption>
  </figure>`;
}

interface Level { usdPerHour: number; orders?: number; sellers?: number }

/** The order book as a ladder: each price level once, bids extend left (blue), asks right (gray). */
export function bookChart(bids: Level[], asks: Level[]): string {
  if (!bids.length && !asks.length) return '<p class="muted small">The book is empty.</p>';
  const prices = [...new Set([...bids, ...asks].map(l => l.usdPerHour))].sort((a, b) => b - a);
  const max = Math.max(1, ...bids.map(b => b.orders ?? 0), ...asks.map(a => a.sellers ?? 0));
  const bestBid = Math.max(0, ...bids.map(b => b.usdPerHour)), bestAsk = Math.min(Infinity, ...asks.map(a => a.usdPerHour));
  const rows = prices.map(p => {
    const b = bids.find(x => x.usdPerHour === p)?.orders ?? 0, a = asks.find(x => x.usdPerHour === p)?.sellers ?? 0;
    const crossing = p <= bestBid && p >= bestAsk;
    return `<div class="ladder-row${crossing ? ' cross' : ''}">
      <div class="ladder-side bid">${b ? `<span class="ladder-n">${b} order${b > 1 ? 's' : ''}</span><i style="width:${(b / max * 100).toFixed(1)}%"></i>` : ''}</div>
      <div class="ladder-price">${usd(p)}</div>
      <div class="ladder-side ask">${a ? `<i style="width:${(a / max * 100).toFixed(1)}%"></i><span class="ladder-n">${a} site${a > 1 ? 's' : ''}</span>` : ''}</div>
    </div>`;
  }).join('');
  return `<div class="ladder" role="table" aria-label="Order book by price level">
    <div class="ladder-head"><span><i class="key bid"></i>Bids: buyers pay up to</span><span>Price per reference hour</span><span><i class="key ask"></i>Asks: sites sell from</span></div>
    ${rows}
  </div>
  ${bestBid >= bestAsk ? `<p class="small muted ladder-note">Shaded rows: a buyer would pay at least what a site asks. Those prices trade as soon as a reader of a selling site is online and lends.</p>` : ''}`;
}
