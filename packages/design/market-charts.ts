// Market page charts: price, value and work over 1 day, 7 days, 30 days or all time, and the order book as a price
// ladder (bids on the left, asks on the right). Plain SVG/HTML, colors from the design tokens; the charts have
// tooltips and a table view.

const usd = (n: number, d = 3) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: d })}`;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

interface Point { at: number; referenceSeconds: number; usd: number; usdPerHour: number; minUsdPerHour: number; maxUsdPerHour: number; tasks: Record<string, number>; computers: number; readers: number }
/** GET /v1/market/history?range=… */
export interface MarketHistory { from: number; stepSeconds: number; points: Point[] }

const DAY = 86_400_000;
const RANGES = { '1d': ['1d', 'in the last 24 hours'], '7d': ['7d', 'in the last 7 days'], '30d': ['30d', 'in the last 30 days'], all: ['All', 'so far'] } as const;
type Range = keyof typeof RANGES;
/** Types of work, each with its own color (market-charts.css); any other task is shown as "Other". */
const TASKS = [['feature-extraction', 'Embeddings'], ['text-generation', 'Text generation'], ['text-classification', 'Classification'], ['automatic-speech-recognition', 'Transcription'], ['image-to-text', 'Image description']] as const;

/** A round axis top: 1, 2, 2.5 or 5 times a power of ten, at least `max`. */
function niceTop(max: number): number {
  if (max <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  return [1, 2, 2.5, 5, 10].map(m => m * p).find(v => v >= max * 1.1) ?? 10 * p;
}

interface Series { name: string; color: string; value: (p: Point) => number }
interface Frame { h: MarketHistory; n: number; step: number }

/** Seconds of work in the unit that suits the largest value shown. */
const timeSize = (max: number) => (max < 180 ? 1 : max < 10_800 ? 60 : 3600);
function timeUnit(max: number): (s: number) => string {
  const div = timeSize(max), name = div === 1 ? 's' : div === 60 ? 'min' : 'h';
  return s => `${(s / div).toLocaleString('en-US', { maximumFractionDigits: s / div < 10 ? 1 : 0 })} ${name}`;
}
/** Dollars with two significant digits at least: these amounts can be far below a cent. */
const money = (n: number) => usd(n, n > 0 && n < 1 ? Math.min(8, Math.ceil(-Math.log10(n)) + 1) : 2);

/** A period's name. Periods of a day or more are UTC days; shorter ones are in the reader's time. */
function when(f: Frame, at: number, full: boolean): string {
  const day = f.step >= DAY, long = f.n * f.step > 300 * DAY;
  const text = (t: number, o: Intl.DateTimeFormatOptions) => new Date(t).toLocaleString('en-GB', day ? { ...o, timeZone: 'UTC' } : o);
  if (!full && f.step >= 6 * 3_600_000 && !long) { // 19-Dec
    const zone = day ? { timeZone: 'UTC' } : {}, d = new Date(at);
    return `${d.toLocaleString('en-US', { day: 'numeric', ...zone })}-${d.toLocaleString('en-US', { month: 'short', ...zone })}`;
  }
  if (!full) return text(at, f.step < 6 * 3_600_000 ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', year: 'numeric' });
  if (day) return text(at, { day: 'numeric', month: 'short', year: 'numeric' }) + (f.step > DAY ? ` and the ${f.step / DAY - 1} days after` : '');
  const time = { hour: '2-digit', minute: '2-digit' } as const;
  return `${text(at, { day: 'numeric', month: 'short', ...time })} to ${text(at + f.step, time)}`;
}

/** One chart: axis, plot and dates. Every label is HTML placed in percent of the plot, so nothing is distorted at any width. */
function figure(f: Frame, title: string, total: string, legend: string, top: number, label: (v: number) => string, plot: string, note: string): string {
  const ticks = [0, top / 2, top], dates = [0, 1, 2, 3].map(k => Math.round(k * (f.n - 1) / 3));
  return `<figure class="chart-box"><figcaption><h3>${title}</h3><span class="chart-total">${total}</span></figcaption>
    ${legend}
    <div class="chart" aria-hidden="true">
      <div class="chart-y">${ticks.map(v => `<span style="top:${(1 - v / top) * 100}%">${label(v)}</span>`).join('')}</div>
      <div class="chart-plot">${ticks.map(v => `<i class="rule" style="top:${(1 - v / top) * 100}%"></i>`).join('')}${plot}</div>
      <div class="chart-x">${dates.map((i, k) => `<span class="${k === 3 ? 'end' : k ? '' : 'start'}" style="left:${k === 3 ? 100 : k ? (i + .5) / f.n * 100 : 0}%">${when(f, f.h.from + i * f.step, false)}</span>`).join('')}</div>
    </div><p class="small muted chart-note">${note}</p></figure>`;
}
const index = (f: Frame, p: Point) => Math.round((p.at - f.h.from) / f.step);
/** The tooltip area of a period: the full height of the plot, so it is easy to reach. */
function slot(f: Frame, p: Point, inner: string, tip: string): string {
  const i = index(f, p), x = (i + .5) / f.n;
  return `<div class="slot${x < .3 ? ' start' : x > .7 ? ' end' : ''}" tabindex="-1" style="left:${i / f.n * 100}%;width:${100 / f.n}%">${inner}<span class="tip"><b>${esc(when(f, p.at, true))}</b>${tip}</span></div>`;
}

/** Columns, one per period, stacked when there are several series. format: how to write values up to a maximum. */
function columns(f: Frame, title: string, series: Series[], format: (max: number) => (v: number) => string, note: string): string {
  const say = (v: number) => format(v)(v), sum = (p: Point) => series.reduce((s, x) => s + x.value(p), 0);
  const most = Math.max(...f.h.points.map(sum)), size = format === timeUnit ? timeSize(most) : 1; // round values in the unit shown
  const top = size * niceTop(most / size), all = f.h.points.reduce((s, p) => s + sum(p), 0);
  const shown = series.filter(x => f.h.points.some(p => x.value(p) > 0));
  const key = (x: Series) => `<i class="key" style="background:var(${x.color})"></i>`;
  const share = (x: Series) => f.h.points.reduce((s, p) => s + x.value(p), 0) / all * 100;
  const legend = series.length < 2 ? '' : `<ul class="chart-legend">${shown.map(x => `<li>${key(x)}${x.name} <span class="muted">${share(x) < 1 ? '&lt; 1' : Math.round(share(x))}%</span></li>`).join('')}</ul>`;
  const plot = f.h.points.map(p => {
    let base = 0;
    const parts = shown.filter(x => x.value(p) > 0);
    const bar = parts.map((x, k) => {
      const v = x.value(p) / top * 100, from = base; base += v;
      return `<i class="col${k === parts.length - 1 ? ' last' : ''}" style="bottom:${from.toFixed(2)}%;height:${v.toFixed(2)}%;background-color:var(${x.color})"></i>`;
    }).join('');
    return slot(f, p, bar, series.length < 2 ? say(sum(p)) : parts.slice().reverse().map(x => `${key(x)}${x.name}: ${say(x.value(p))}<br>`).join('') + `<small>Total: ${say(sum(p))}</small>`);
  }).join('');
  return figure(f, title, say(all), legend, top, format(most), plot, note);
}

/** The highest, average and lowest price per period, each a line. A marker shows under the pointer, or for a single period. */
function price(f: Frame): string {
  const pts = f.h.points, top = niceTop(Math.max(...pts.map(p => p.maxUsdPerHour))), last = pts.at(-1)!;
  const lines = [['Maximum', '--chart-2', (p: Point) => p.maxUsdPerHour], ['Minimum', '--chart-3', (p: Point) => p.minUsdPerHour], ['Average', '--chart-1', (p: Point) => p.usdPerHour]] as const;
  const shown = [lines[0], lines[2], lines[1]]; // from top to bottom; the average is drawn last, over the others
  const x = (p: Point) => (index(f, p) + .5) / f.n * 100, y = (v: number) => ((1 - v / top) * 100).toFixed(2);
  const average = pts.reduce((s, p) => s + p.usd, 0) / pts.reduce((s, p) => s + p.referenceSeconds, 0) * 3600;
  const key = (color: string) => `<i class="key line-key" style="background:var(${color})"></i>`;
  const svg = `<svg viewBox="0 0 100 100" preserveAspectRatio="none">${pts.length > 1 ? lines.map(([, color, v]) => `<path d="${pts.map((p, i) => `${i ? 'L' : 'M'}${x(p).toFixed(2)},${y(v(p))}`).join(' ')}" class="line" style="stroke:var(${color})"/>`).join('') : ''}
    <line x1="${x(last).toFixed(2)}" x2="100" y1="${y(last.usdPerHour)}" y2="${y(last.usdPerHour)}" class="proj"/></svg>`;
  const slots = pts.map(p => slot(f, p, lines.map(([, color, v]) => `<i class="dot${pts.length === 1 ? ' alone' : ''}" style="top:${y(v(p))}%;background:var(${color})"></i>`).join(''),
    shown.map(([name, color, v]) => `${key(color)}${name}: ${usd(v(p))}<br>`).join('') + `<small>${timeUnit(p.referenceSeconds)(p.referenceSeconds)} of work</small>`)).join('');
  return figure(f, 'Price per reference hour', `${usd(average)} on average`, `<ul class="chart-legend">${shown.map(([name, color]) => `<li>${key(color)}${name}</li>`).join('')}</ul>`,
    top, v => usd(v), svg + slots, 'Prices of all markets in each period. The average is weighted by the work done.');
}

function charts(h: MarketHistory, range: Range, now = Date.now()): string {
  const step = h.stepSeconds * 1000;
  if (!h.points.length) return `<p class="muted small">There were no trades ${RANGES[range][1]}.</p>`;
  const f: Frame = { h, step, n: Math.max(1, Math.floor((now - h.from) / step) + 1, ...h.points.map(p => Math.round((p.at - h.from) / step) + 1)) };
  const other = (p: Point) => { const rest = p.referenceSeconds - TASKS.reduce((s, [id]) => s + (p.tasks[id] ?? 0), 0); return rest < .001 ? 0 : rest; };
  const byTask: Series[] = [...TASKS.map(([id, name], i) => ({ name, color: `--chart-${i + 1}`, value: (p: Point) => p.tasks[id] ?? 0 })), { name: 'Other', color: '--pw-text-muted', value: other }];
  const byDevice: Series[] = [{ name: 'Connected computers', color: '--chart-7', value: p => p.computers }, { name: 'Readers of sites', color: '--chart-6', value: p => p.readers }];
  const time = (s: number) => (s > 0 ? timeUnit(s)(s) : '–'), used = [...byTask.filter(s => h.points.some(p => s.value(p) > 0)), ...byDevice];
  return `<div class="chart-grid">${price(f)}
    ${columns(f, 'Value of trades', [{ name: 'Value', color: '--pw-accent', value: p => p.usd }], () => money, 'Accepted work multiplied by its price.')}
    ${columns(f, 'Work by type', byTask, timeUnit, 'Accepted work, in time of the reference device.')}
    ${columns(f, 'Work by kind of device', byDevice, timeUnit, 'Computers are connected by their owners. Readers lend while they read a page.')}</div>
  <details class="chart-table"><summary class="small">Show as a table</summary><div class="table-wrap"><table><thead><tr><th>Period</th><th>Average price /h</th><th>Minimum</th><th>Maximum</th><th>Value</th><th>Work</th>${used.map(s => `<th>${s.name}</th>`).join('')}</tr></thead>
    <tbody>${h.points.slice().reverse().map(p => `<tr><td>${esc(when(f, p.at, true))}</td><td>${usd(p.usdPerHour)}</td><td>${usd(p.minUsdPerHour)}</td><td>${usd(p.maxUsdPerHour)}</td><td>${money(p.usd)}</td><td>${time(p.referenceSeconds)}</td>${used.map(s => `<td>${time(s.value(p))}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details>`;
}

/**
 * The market's charts (price, value, work by type and by kind of device) under one choice of period.
 * load reads GET /v1/market/history?range=…. Returns a function that reads the chosen period again.
 */
export function marketCharts(el: HTMLElement, load: (range: string) => Promise<MarketHistory>): () => Promise<void> {
  let range: Range = '7d', shown = '';
  el.innerHTML = `<div class="chart-ranges" role="group" aria-label="Period shown in the charts">${Object.entries(RANGES).map(([k, r]) => `<button type="button" data-range="${k}" aria-pressed="${k === range}">${r[0]}</button>`).join('')}</div><div data-plot></div>`;
  const plot = el.querySelector<HTMLElement>('[data-plot]')!, buttons = [...el.querySelectorAll<HTMLButtonElement>('[data-range]')];
  const draw = async () => {
    const want = range;
    try {
      const h = await load(want), key = want + JSON.stringify(h);
      if (want !== range || key === shown) return; // another period was chosen meanwhile, or nothing changed
      if (shown.startsWith(want) && plot.querySelector('.slot:hover, .slot:focus')) return; // keep an open tooltip
      const open = plot.querySelector('details')?.open ?? false;
      plot.innerHTML = charts(h, want); shown = key;
      const table = plot.querySelector('details'); if (table) table.open = open;
    } catch { if (want === range && !shown.startsWith(want)) { shown = ''; plot.innerHTML = '<p class="muted small">The history could not be read. Try again in a minute.</p>'; } }
  };
  for (const b of buttons) b.onclick = () => {
    range = b.dataset.range as Range;
    for (const x of buttons) x.setAttribute('aria-pressed', String(x === b));
    void draw();
  };
  void draw();
  return draw;
}

interface Level { usdPerHour: number; orders?: number; sellers?: number }

/** The order book as a ladder: each price level once, bids extend left (blue), asks right (gray). */
export function bookChart(bids: Level[], asks: Level[]): string {
  if (!bids.length && !asks.length) return '<p class="muted small">The order book is empty.</p>';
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
  ${bestBid >= bestAsk ? `<p class="small muted ladder-note">In the shaded rows, buyers offer at least the price asked by a site. Trades at these prices take place when a reader of a selling site is lending.</p>` : ''}`;
}
