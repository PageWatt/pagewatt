// Market page charts: price, value and work over 1 day, 7 days, 30 days or all time, and the order book as a price
// ladder (bids on the left, asks on the right). Plain SVG/HTML, colors from the design tokens; the charts have
// tooltips and a table view.

const usd = (n: number, d = 3) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: d })}`;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

interface Point { at: number; referenceSeconds: number; usd: number; usdPerHour: number; minUsdPerHour: number; maxUsdPerHour: number; tasks: Record<string, number>; computers: number; readers: number }
/** GET /v1/market/history?range=… */
interface Candle { at: number; open: number; high: number; low: number; close: number; referenceSeconds: number }
export interface MarketHistory { from: number; stepSeconds: number; points: Point[]; candleSeconds?: number; candles?: Candle[]; lastUsdPerHour?: number | null; priorUsdPerHour?: number | null }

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
  return `<figure class="chart-box${title.startsWith('Price') ? ' wide' : ''}"><figcaption><h3>${title}</h3><span class="chart-total">${total}</span></figcaption>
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

/**
 * The average price of a period, weighted by the work done, over the hours with trades only: hours without a trade
 * and work recorded at a price of zero are left out, so quiet hours do not pull it down. Null without any trade.
 */
export function tradedAverage(points: Array<Pick<Point, 'referenceSeconds' | 'usd'>>): number | null {
  const traded = points.filter(p => p.referenceSeconds > 0 && p.usd > 0);
  const seconds = traded.reduce((s, p) => s + p.referenceSeconds, 0);
  return seconds > 0 ? traded.reduce((s, p) => s + p.usd, 0) / seconds * 3600 : null;
}

/** The highest, average and lowest price per period, each a line. A marker shows under the pointer, or for a single period. */
function price(f: Frame): string {
  const pts = f.h.points, top = niceTop(Math.max(...pts.map(p => p.maxUsdPerHour))), last = pts.at(-1)!;
  const lines = [['Maximum', '--chart-2', (p: Point) => p.maxUsdPerHour], ['Minimum', '--chart-3', (p: Point) => p.minUsdPerHour], ['Average', '--chart-1', (p: Point) => p.usdPerHour]] as const;
  const shown = [lines[0], lines[2], lines[1]]; // from top to bottom; the average is drawn last, over the others
  const x = (p: Point) => (index(f, p) + .5) / f.n * 100, y = (v: number) => ((1 - v / top) * 100).toFixed(2);
  const average = tradedAverage(pts) ?? 0;
  const key = (color: string) => `<i class="key line-key" style="background:var(${color})"></i>`;
  const svg = `<svg viewBox="0 0 100 100" preserveAspectRatio="none">${pts.length > 1 ? lines.map(([, color, v]) => `<path d="${pts.map((p, i) => `${i ? 'L' : 'M'}${x(p).toFixed(2)},${y(v(p))}`).join(' ')}" class="line" style="stroke:var(${color})"/>`).join('') : ''}
    <line x1="${x(last).toFixed(2)}" x2="100" y1="${y(last.usdPerHour)}" y2="${y(last.usdPerHour)}" class="proj"/></svg>`;
  const slots = pts.map(p => slot(f, p, lines.map(([, color, v]) => `<i class="dot${pts.length === 1 ? ' alone' : ''}" style="top:${y(v(p))}%;background:var(${color})"></i>`).join(''),
    shown.map(([name, color, v]) => `${key(color)}${name}: ${usd(v(p))}<br>`).join('') + `<small>${timeUnit(p.referenceSeconds)(p.referenceSeconds)} of work</small>`)).join('');
  return figure(f, 'Price per reference hour', `${usd(average)} on average`, `<ul class="chart-legend">${shown.map(([name, color]) => `<li>${key(color)}${name}</li>`).join('')}</ul>`,
    top, v => usd(v), svg + slots, 'Prices of all markets in each period. The average is weighted by the work done and counts only periods with trades.');
}

/**
 * Price candles: for each period, the first and last price (the body: outlined when the price rose, filled when it
 * fell) and the highest and lowest (the line). Periods from before candles were recorded show their range and average
 * in gray. A dashed line marks the price of the last completed lease. The scale starts near the lowest price shown.
 */
function candleChart(h: MarketHistory, now: number, range: Range): string {
  const cs = h.candles!, step = h.candleSeconds! * 1000, last = h.lastUsdPerHour ?? null, avg = tradedAverage(h.points);
  const f: Frame = { h, step, n: Math.max(1, Math.floor((now - h.from) / step) + 1) };
  const covered = (p: Point) => cs.some(c => c.at >= p.at && c.at < p.at + h.stepSeconds * 1000);
  const old = h.points.filter(p => !covered(p));
  const prior = h.priorUsdPerHour ?? null;
  const values = [...cs.flatMap(c => [c.high, c.low]), ...old.flatMap(p => [p.maxUsdPerHour, p.minUsdPerHour]), ...(last === null ? [] : [last]), ...(prior === null ? [] : [prior])];
  let lo = Math.min(...values), hi = Math.max(...values);
  const pad = hi > lo ? (hi - lo) * .15 : hi * .1 || .01;
  lo = Math.max(0, lo - pad); hi += pad;
  const y = (v: number) => ((v - lo) / (hi - lo) * 100), pct = (v: number) => y(v).toFixed(2);
  const at = (t: number) => Math.round((t - h.from) / step);
  const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const span = (t: number, ms: number) => step < DAY ? `${new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${clock(t)} to ${clock(t + ms)}` : when(f, t, true);
  const place = (i: number, w: number, inner: string, tip: string) => {
    const x = (i + w / 2) / f.n;
    return `<div class="slot${x < .3 ? ' start' : x > .7 ? ' end' : ''}" tabindex="-1" style="left:${i / f.n * 100}%;width:${w / f.n * 100}%">${inner}<span class="tip">${tip}</span></div>`;
  };
  const ranges = old.map(p => place(at(p.at), Math.max(1, h.stepSeconds * 1000 / step), `<i class="range" style="bottom:${pct(p.minUsdPerHour)}%;height:${Math.max(.5, y(p.maxUsdPerHour) - y(p.minUsdPerHour)).toFixed(2)}%"></i><i class="avg" style="bottom:${pct(p.usdPerHour)}%"></i>`,
    `<b>${esc(span(p.at, h.stepSeconds * 1000))}</b>Average: ${usd(p.usdPerHour)}<br>Lowest: ${usd(p.minUsdPerHour)} · highest: ${usd(p.maxUsdPerHour)}<br><small>Before candles were recorded</small>`)).join('');
  const candles = cs.map(c => {
    const dir = c.close > c.open ? 'up' : c.close < c.open ? 'down' : 'flat';
    const body = Math.abs(y(c.close) - y(c.open));
    return place(at(c.at), 1, `<i class="wick" style="bottom:${pct(c.low)}%;height:${(y(c.high) - y(c.low)).toFixed(2)}%"></i><i class="body ${dir}" style="bottom:${pct(Math.min(c.open, c.close))}%;height:${body.toFixed(2)}%"></i>`,
      `<b>${esc(span(c.at, step))}</b>${dir === 'up' ? 'Rose' : dir === 'down' ? 'Fell' : 'Unchanged'}: ${usd(c.open)} → ${usd(c.close)}<br>Highest: ${usd(c.high)} · lowest: ${usd(c.low)}<br><small>${timeUnit(c.referenceSeconds)(c.referenceSeconds)} of work</small>`);
  }).join('');
  // Periods without a trade: a flat gray mark at the last price, once a price is known (none is invented before it).
  const traded = new Map(cs.map(c => [at(c.at), c])), first = cs.length ? at(cs[0]!.at) : f.n;
  const quiet: string[] = [];
  let price = prior;
  for (let i = 0; i < f.n; i++) {
    const c = traded.get(i);
    if (c) { price = c.close; continue; }
    if (price === null || old.some(p => i >= at(p.at) && i < at(p.at) + h.stepSeconds * 1000 / step) || (prior === null && i < first)) continue;
    quiet.push(place(i, 1, `<i class="body none" style="bottom:${pct(price)}%"></i>`, `<b>${esc(span(h.from + i * step, step))}</b>No trade<br>Last price: ${usd(price)}`));
  }
  const lastLine = last === null ? '' : `<i class="last-price" style="bottom:${pct(last)}%"><span>${usd(last)}</span></i>`;
  const ticks = [lo, (lo + hi) / 2, hi], dates = [0, 1, 2, 3].map(k => Math.round(k * (f.n - 1) / 3));
  const key = (cls: string) => `<i class="key candle-key ${cls}"></i>`;
  return `<figure class="chart-box wide"><figcaption><h3>Price per reference hour</h3><span class="chart-total">${[last === null ? '' : `Last ${usd(last)}`, avg === null ? '' : `average ${usd(avg)} ${RANGES[range][1]}`].filter(Boolean).join(' · ')}</span></figcaption>
    <ul class="chart-legend"><li>${key('up')}Rose</li><li>${key('down')}Fell</li><li>${key('none')}No trade</li><li>${key('last')}Last price</li>${old.length ? `<li>${key('range')}Before candles</li>` : ''}</ul>
    <div class="chart candles" aria-hidden="true">
      <div class="chart-y">${ticks.map(v => `<span style="top:${100 - y(v)}%">${usd(v)}</span>`).join('')}</div>
      <div class="chart-plot">${ticks.map(v => `<i class="rule" style="top:${100 - y(v)}%"></i>`).join('')}${ranges}${quiet.join('')}${candles}${lastLine}</div>
      <div class="chart-x">${dates.map((i, k) => `<span class="${k === 3 ? 'end' : k ? '' : 'start'}" style="left:${k === 3 ? 100 : k ? (i + .5) / f.n * 100 : 0}%">${when(f, h.from + i * step, false)}</span>`).join('')}</div>
    </div><p class="small muted chart-note">${step < 3_600_000 ? `One candle per ${step / 60_000} minutes` : step < DAY ? `One candle per ${step / 3_600_000} hours` : step === DAY ? 'One candle per day' : 'One candle per period'}: the price of the first and last completed lease (body), the highest and lowest (line). The average is weighted by the work done and counts only the hours with trades. Candles are recorded since 22 December 2026.</p></figure>`;
}

function charts(h: MarketHistory, range: Range, now = Date.now()): string {
  const step = h.stepSeconds * 1000;
  if (!h.points.length) return `<p class="muted small">There were no trades ${RANGES[range][1]}.</p>`;
  const f: Frame = { h, step, n: Math.max(1, Math.floor((now - h.from) / step) + 1, ...h.points.map(p => Math.round((p.at - h.from) / step) + 1)) };
  const other = (p: Point) => { const rest = p.referenceSeconds - TASKS.reduce((s, [id]) => s + (p.tasks[id] ?? 0), 0); return rest < .001 ? 0 : rest; };
  const byTask: Series[] = [...TASKS.map(([id, name], i) => ({ name, color: `--chart-${i + 1}`, value: (p: Point) => p.tasks[id] ?? 0 })), { name: 'Other', color: '--pw-text-muted', value: other }];
  const byDevice: Series[] = [{ name: 'Connected computers', color: '--chart-7', value: p => p.computers }, { name: 'Readers of sites', color: '--chart-6', value: p => p.readers }];
  const time = (s: number) => (s > 0 ? timeUnit(s)(s) : '–'), used = [...byTask.filter(s => h.points.some(p => s.value(p) > 0)), ...byDevice];
  return `<div class="chart-grid">${h.candles?.length ? candleChart(h, now, range) : price(f)}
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
  let range: Range = '1d', shown = ''; // the last 24 hours first: the market moves within a day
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
  // The 1-day view follows the market live (every 10 s); longer periods every minute. Nothing is read while the tab is hidden.
  let tick = 0;
  const timer = setInterval(() => {
    if (!el.isConnected) return clearInterval(timer);
    if (document.hidden || (range !== '1d' && ++tick % 6)) return;
    void draw();
  }, 10_000);
  return draw;
}

interface Level { usdPerHour: number; market?: string; orders?: number; sellers?: number; standing?: number; wantSeconds?: number; forecastSeconds?: number; auto?: number }
interface Auction { interval: number; usdPerHour: number | null; tradedSeconds: number; demandSeconds: number; supplySeconds: number }

/** A market's type of work in words ("Text generation"), from its id (task@model…). */
export function taskName(market: string): string {
  const task = market.split('@')[0]!;
  return TASKS.find(([id]) => id === task)?.[1] ?? task;
}
const secs = (s: number) => (s > 0 ? timeUnit(s)(s) : '0 s');

/**
 * Depth: the work buyers want at each price or higher (bids, blue, falling to the right) and the work sites offer at
 * each price or lower (asks, gray, rising to the right), from the last auction. Where they cross, trades happen.
 */
function depthChart(bids: Level[], asks: Level[], last: number | null): string {
  const want = bids.reduce((s, b) => s + (b.wantSeconds ?? 0), 0), offer = asks.reduce((s, a) => s + (a.forecastSeconds ?? 0), 0);
  if (!want && !offer) return '';
  const prices = [...new Set([...bids, ...asks].map(l => l.usdPerHour).concat(last ?? []))].sort((a, b) => a - b);
  const pad = Math.max((prices.at(-1)! - prices[0]!) * .08, .01), lo = Math.max(0, prices[0]! - pad), hi = prices.at(-1)! + pad;
  const D = (p: number) => bids.filter(b => b.usdPerHour >= p).reduce((s, b) => s + (b.wantSeconds ?? 0), 0);
  const S = (p: number) => asks.filter(a => a.usdPerHour <= p).reduce((s, a) => s + (a.forecastSeconds ?? 0), 0);
  const size = timeSize(Math.max(want, offer)), top = size * niceTop(Math.max(want, offer) / size);
  const x = (p: number) => ((p - lo) / (hi - lo) * 100).toFixed(2), y = (v: number) => ((1 - v / top) * 100).toFixed(2);
  // Step lines: the bid curve drops after each bid price, the ask curve rises at each ask price.
  let d = `M${x(lo)},${y(D(lo))}`;
  for (const p of [...new Set(bids.map(b => b.usdPerHour))].sort((a, b) => a - b)) d += ` H${x(p)} V${y(D(p + 1e-9))}`;
  d += ` H${x(hi)}`;
  let a = `M${x(lo)},${y(0)}`;
  for (const p of [...new Set(asks.map(l => l.usdPerHour))].sort((m, n) => m - n)) a += ` H${x(p)} V${y(S(p))}`;
  a += ` H${x(hi)}`;
  const area = (path: string) => `${path} V100 H${x(lo)} Z`;
  const svg = `<svg viewBox="0 0 100 100" preserveAspectRatio="none">
    <path d="${area(d)}" class="depth-fill bid"/><path d="${area(a)}" class="depth-fill ask"/>
    <path d="${d}" class="line" style="stroke:var(--pw-accent)"/><path d="${a}" class="line" style="stroke:var(--pw-text-muted)"/></svg>`;
  const marker = last === null ? '' : `<i class="depth-last" style="left:${x(last)}%"><span>Last ${usd(last)}</span></i>`;
  // Tooltips: one area per price level, reaching halfway to its neighbors.
  const slots = prices.map((p, k) => {
    const from = k ? (prices[k - 1]! + p) / 2 : lo, to = k < prices.length - 1 ? (p + prices[k + 1]!) / 2 : hi, mid = (p - lo) / (hi - lo);
    return `<div class="slot${mid < .3 ? ' start' : mid > .7 ? ' end' : ''}" tabindex="-1" style="left:${x(from)}%;width:${(Number(x(to)) - Number(x(from))).toFixed(2)}%">
      <span class="tip"><b>At ${usd(p)} per hour</b><i class="key bid"></i>Buyers want ${secs(D(p))} at this price or more<br><i class="key ask"></i>Sites offer ${secs(S(p))} at this price or less</span></div>`;
  }).join('');
  const ticks = [lo, (lo + hi) / 2, hi];
  return `<figure class="chart-box depth"><figcaption><h3>Depth</h3><span class="chart-total">${secs(want)} wanted · ${secs(offer)} offered</span></figcaption>
    <ul class="chart-legend"><li><i class="key bid"></i>Work buyers want, at the price or more</li><li><i class="key ask"></i>Work sites offer, at the price or less</li></ul>
    <div class="chart" aria-hidden="true">
      <div class="chart-y">${[0, top / 2, top].map(v => `<span style="top:${y(v)}%">${timeUnit(top)(v)}</span>`).join('')}</div>
      <div class="chart-plot">${[0, top / 2, top].map(v => `<i class="rule" style="top:${y(v)}%"></i>`).join('')}${svg}${marker}${slots}</div>
      <div class="chart-x">${ticks.map((p, k) => `<span class="${k === 2 ? 'end' : k ? '' : 'start'}" style="left:${k * 50}%">${usd(p)}</span>`).join('')}</div>
    </div><p class="small muted chart-note">From the last auction, in time of the reference device, by price per reference hour. Trades take place where buyers want more than sites offer at the same price.</p></figure>`;
}

/**
 * The order book: the depth chart, then a ladder with each price level once, bids to the left (blue) and asks to the
 * right (gray). Bars show the work wanted or offered at the last auction; a line marks the last price.
 */
export function bookChart(bids: Level[], asks: Level[], last: number | null = null): string {
  if (!bids.length && !asks.length) return '<p class="muted small">The order book is empty.</p>';
  // Bars show work in seconds where the last auction gave amounts; a side without them shows how many orders or sites.
  const bidWork = bids.some(b => b.wantSeconds), askWork = asks.some(a => a.forecastSeconds);
  const size = (l: Level, side: 'bid' | 'ask') => side === 'bid' ? (bidWork ? l.wantSeconds : l.orders) ?? 0 : (askWork ? l.forecastSeconds : l.sellers) ?? 0;
  const prices = [...new Set([...bids, ...asks].map(l => l.usdPerHour))].sort((a, b) => b - a);
  const at = (p: number) => ({ b: bids.filter(x => x.usdPerHour === p), a: asks.filter(x => x.usdPerHour === p) });
  const sum = (side: 'bid' | 'ask', p: number) => (side === 'bid' ? at(p).b : at(p).a).reduce((s, l) => s + size(l, side), 0);
  const most = (side: 'bid' | 'ask') => Math.max(1e-9, ...prices.map(p => sum(side, p)));
  const shared = bidWork && askWork ? Math.max(most('bid'), most('ask')) : 0; // one scale only when both sides are in seconds
  const width = (v: number, side: 'bid' | 'ask') => (v > 0 ? Math.max(2, v / (shared || most(side)) * 100) : 0).toFixed(1);
  let marked = last === null;
  const rows = prices.map(p => {
    const { b, a } = at(p);
    const bw = b.reduce((s, l) => s + size(l, 'bid'), 0), aw = a.reduce((s, l) => s + size(l, 'ask'), 0);
    const names = [...new Set(b.map(l => taskName(l.market ?? '')))].join(', '), own = b.some(l => l.standing);
    const orders = b.reduce((s, l) => s + (l.orders ?? 0), 0), sellers = a.reduce((s, l) => s + (l.sellers ?? 0), 0);
    const bidText = b.length ? `<span class="ladder-what">${esc(names)}${own ? ' <span class="ladder-own" title="A standing order of PageWatt for its own sites">PageWatt</span>' : ''} · </span>${bidWork ? `${secs(bw)} wanted` : `${orders} order${orders > 1 ? 's' : ''}`}` : '';
    const auto = a.reduce((s, l) => s + (l.auto ?? 0), 0);
    const askText = a.length ? `${sellers} site${sellers > 1 ? 's' : ''}${auto ? ` <span class="ladder-own" title="${auto === sellers ? 'Automatic price' : `${auto} of them with an automatic price`}: it follows the market, never below the seller's minimum">auto</span>` : ''}${askWork ? ` · ${secs(aw)} offered` : ''}` : '';
    let line = '';
    if (!marked && p <= last!) { marked = true; if (p < last!) line = `<div class="ladder-last" role="row"><span>Last price ${usd(last!)}</span></div>`; }
    const isLast = last !== null && p === last;
    return `${line}<div class="ladder-row${isLast ? ' at-last' : ''}" role="row">
      <div class="ladder-side bid">${b.length ? `<span class="ladder-n">${bidText}</span><i style="width:${width(bw, 'bid')}%"></i>` : ''}</div>
      <div class="ladder-price">${usd(p)}${isLast ? '<small>last</small>' : ''}</div>
      <div class="ladder-side ask">${a.length ? `<i style="width:${width(aw, 'ask')}%"></i><span class="ladder-n">${askText}</span>` : ''}</div>
    </div>`;
  }).join('') + (marked ? '' : `<div class="ladder-last" role="row"><span>Last price ${usd(last!)}</span></div>`);
  return `${depthChart(bids, asks, last)}<div class="ladder" role="table" aria-label="Order book by price level">
    <div class="ladder-head"><span><i class="key bid"></i>Bids: buyers pay up to</span><span>Price per reference hour</span><span><i class="key ask"></i>Asks: sites sell from</span></div>
    ${rows}
  </div>
  <p class="small muted ladder-note">${bidWork || askWork ? 'Bars show the work wanted and offered at the last auction, in time of the reference device.' : 'Bars show the number of orders and selling sites.'} Participants are not identified; PageWatt's own standing orders are marked, and so are automatic prices (auto), which follow the market.</p>`;
}

/**
 * The last auctions, oldest to newest: work wanted (outlined), work traded (filled) and work offered (a gray mark).
 * interval: seconds per auction interval (an auction's time is its interval number times this).
 */
export function auctionStrip(recent: Auction[], interval: number): string {
  const list = recent.slice(0, 30).reverse();
  if (!list.length) return '<p class="muted small">No auction has taken place recently. Auctions take place when bids are open and capacity is online.</p>';
  const most = Math.max(...list.map(r => Math.max(r.demandSeconds, r.supplySeconds, r.tradedSeconds)));
  const size = timeSize(most), top = size * niceTop(most / size), n = 30;
  const y = (v: number) => (v / top * 100).toFixed(2), time = (r: Auction) => new Date(r.interval * interval * 1000);
  const clock = (d: Date) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const cols = list.map((r, k) => {
    const i = n - list.length + k, pos = (i + .5) / n;
    return `<div class="slot${pos < .3 ? ' start' : pos > .7 ? ' end' : ''}${k === list.length - 1 ? ' newest' : ''}" tabindex="-1" style="left:${i / n * 100}%;width:${100 / n}%">
      <i class="col want" style="bottom:0;height:${y(r.demandSeconds)}%"></i><i class="col last traded" style="bottom:0;height:${y(r.tradedSeconds)}%"></i>
      <i class="offer" style="bottom:${y(r.supplySeconds)}%"></i>
      <span class="tip"><b>${clock(time(r))}</b>${r.usdPerHour === null ? 'No price: nothing matched' : `Price: ${usd(r.usdPerHour)} per hour`}<br>
      <i class="key traded"></i>Traded: ${secs(r.tradedSeconds)}<br><i class="key want"></i>Wanted: ${secs(r.demandSeconds)}<br><i class="key ask"></i>Offered: ${secs(r.supplySeconds)}</span></div>`;
  }).join('');
  return `<figure class="chart-box auctions"><figcaption><h3>Latest auctions</h3><span class="chart-total">${list.length} shown</span></figcaption>
    <ul class="chart-legend"><li><i class="key traded"></i>Traded</li><li><i class="key want"></i>Wanted</li><li><i class="key ask"></i>Offered</li></ul>
    <div class="chart" aria-hidden="true">
      <div class="chart-y">${[0, top / 2, top].map(v => `<span style="top:${100 - Number(y(v))}%">${timeUnit(top)(v)}</span>`).join('')}</div>
      <div class="chart-plot">${[0, top / 2, top].map(v => `<i class="rule" style="top:${100 - Number(y(v))}%"></i>`).join('')}${cols}</div>
      <div class="chart-x"><span class="start" style="left:${(n - list.length) / n * 100}%">${clock(time(list[0]!))}</span><span class="end" style="left:100%">${clock(time(list.at(-1)!))}</span></div>
    </div><p class="small muted chart-note">Each auction matches the work buyers want with the capacity online, at most every ${interval} seconds. Wanted work often exceeds what is offered: more readers or computers would be needed.</p></figure>`;
}

/**
 * A "Live" line for a page that reads the market every few seconds: when it last succeeded, ticking each second,
 * and paused while the tab is hidden. Call ok() after each successful read and fail() after a failed one.
 */
export function liveStatus(el: HTMLElement): { ok: () => void; fail: () => void } {
  let at = 0, failed = false;
  const paint = () => {
    if (!el.isConnected) return clearInterval(timer);
    const s = Math.round((Date.now() - at) / 1000);
    el.innerHTML = document.hidden ? '<i class="live-dot paused"></i>Paused while this tab is hidden'
      : failed ? '<i class="live-dot down"></i>The market could not be read. Trying again'
      : at ? `<i class="live-dot"></i>Live · updated ${s < 2 ? 'just now' : `${s} s ago`}` : 'Loading…';
  };
  const timer = setInterval(paint, 1000);
  document.addEventListener('visibilitychange', paint);
  paint();
  return { ok: () => { at = Date.now(); failed = false; paint(); }, fail: () => { failed = true; paint(); } };
}

/** ▲ or ▼ after a price that moved since the previous reading. */
export function priceMove(before: number | null | undefined, now: number | null): string {
  if (before == null || now === null || before === now) return '';
  return now > before ? ' <span class="move up" title="Up since the previous reading">▲</span>' : ' <span class="move down" title="Down since the previous reading">▼</span>';
}
