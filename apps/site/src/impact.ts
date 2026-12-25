// pagewatt.com/stats/: the hosted network's public numbers, from GET /v1/network (counts only).

const API = 'https://api.pagewatt.com';
const $ = <T extends Element = HTMLElement>(s: string, root: ParentNode = document) => root.querySelector<T>(s);
const fmt = (n: number, d = 0) => n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });

interface Day { day: string; own: number; exchange: number; market: number; platform: number }
interface Network {
  at: number;
  total: { tasks: number; referenceHours: number; byPurpose: Record<string, { tasks: number; referenceHours: number }> };
  days: Day[];
  contributors: { last30Days: number };
  sites: { contributing30Days: number };
  checks?: { since: string; results: number; freshShare: number; kinds: Record<string, { results: number; share: number }> } | null;
  /** Tasks of the last 30 days by kind of device (counted since 25 Dec 2026). */
  devices?: { since: string; computers: number; mobile: number; speed?: { computers: number | null; mobile: number | null } } | null;
}

/** The desktop/mobile split: computers, and phones and tablets. */
function devices(d: Network['devices']) {
  const body = $('[data-devices]'), note = $('[data-devices-note]');
  if (!body) return;
  const all = d ? d.computers + d.mobile : 0;
  const share = (n: number) => all ? `${Math.round(n * 1000 / all) / 10}%` : '–';
  const speed = (v: number | null | undefined) => v == null ? '–' : `${fmt(v, 2)}×`;
  body.innerHTML = ([['Computers', d?.computers ?? 0, d?.speed?.computers], ['Phones and tablets', d?.mobile ?? 0, d?.speed?.mobile]] as Array<[string, number, number | null | undefined]>)
    .map(([name, n, v]) => `<tr><td>${name}</td><td class="num">${fmt(n)}</td><td class="num">${share(n)}</td><td class="num">${speed(v)}</td></tr>`).join('');
  if (note && d) note.innerHTML = `Counted since ${label(d.since)}. Phones and tablets lend at most 10% of their GPU by default (<a href="/docs/devices/">Phones, tablets and laptops</a>). The speed is the work done per second of GPU work, compared with the reference laptop at full speed, shown once a minute of work has been counted; the <a href="https://bench.pagewatt.com/">GPU speed test</a> measures a single device.`;
}

const PURPOSES: Array<[keyof Omit<Day, 'day'>, string, string]> = [
  ['own', 'Own sites', "Work for the site the reader was on: its search index, transcripts, alt text."],
  ['exchange', 'Exchange', 'Idle capacity used by another site in exchange for credits.'],
  ['market', 'Market', 'Capacity sold to a buyer, at the market price.'],
  ['platform', 'Platform share', "1 task in 100, for PageWatt's own public-data jobs."]
];

const hours = (h: number) => h < 10 ? fmt(h, 2) : fmt(h, h < 100 ? 1 : 0);
const total = (d: Day) => d.own + d.exchange + d.market + d.platform;
/** 2026-12-19 → 19-Dec */
const label = (day: string) => `${Number(day.slice(8, 10))}-${new Date(day + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })}`;

function chart(el: HTMLElement, days: Day[]) {
  const max = Math.max(1, ...days.map(total));
  // A round top value for the axis: 1, 2 or 5 times a power of ten.
  const p = 10 ** Math.floor(Math.log10(max)), top = [1, 2, 5, 10].map(m => m * p).find(v => v >= max)!;
  el.innerHTML = `<div class="impact__axis">${[top, top / 2, 0].map(v => `<span>${fmt(v)}</span>`).join('')}</div>
    <div class="impact__plot"><div class="impact__grid"><i></i><i></i><i></i></div>
      <div class="impact__bars">${days.map(d => {
        const n = total(d);
        return `<button type="button" class="impact__bar" style="--h:${(n / top * 100).toFixed(2)}%" aria-label="${label(d.day)}: ${fmt(n)} tasks"><span class="impact__tip"><b>${label(d.day)}</b>${fmt(n)} tasks${n ? `<br><small>${PURPOSES.filter(([k]) => d[k]).map(([k, name]) => `${name} ${fmt(d[k])}`).join(' · ')}</small>` : ''}</span></button>`;
      }).join('')}</div>
      <div class="impact__x"><span>${label(days[0]!.day)}</span><span>${label(days[Math.floor(days.length / 2)]!.day)}</span><span>${label(days.at(-1)!.day)}</span></div>
    </div>`;
}

function render(n: Network) {
  const set = (f: string, v: string) => document.querySelectorAll(`[data-f="${f}"]`).forEach(e => { e.textContent = v; });
  set('tasks', fmt(n.total.tasks));
  const h = n.total.referenceHours;
  set('hours', h < 1 ? fmt(h * 60, 1) : hours(h));
  set('hoursUnit', h < 1 ? 'ref. min' : 'ref. h');
  set('marketTasks', fmt(n.total.byPurpose.market?.tasks ?? 0));
  set('contributors', fmt(n.contributors.last30Days));
  set('sites', fmt(n.sites.contributing30Days));
  chart($('[data-chart]')!, n.days);
  $('[data-days]')!.innerHTML = [...n.days].reverse().map(d => `<tr><td>${label(d.day)}</td>${PURPOSES.map(([k]) => `<td class="num">${fmt(d[k])}</td>`).join('')}</tr>`).join('');
  const unit = $('[data-unit]'); if (unit) unit.textContent = h < 1 ? 'Reference minutes' : 'Reference hours';
  $('[data-purposes]')!.innerHTML = PURPOSES.map(([k, name, what]) => {
    const b = n.total.byPurpose[k] ?? { tasks: 0, referenceHours: 0 };
    return `<tr><th scope="row">${name}</th><td>${what}</td><td class="num">${fmt(b.tasks)}</td><td class="num">${h < 1 ? fmt(b.referenceHours * 60, 1) : hours(b.referenceHours)}</td></tr>`;
  }).join('');
}

const CHECKS: Array<[string, string, string]> = [
  ['useful', 'Useful', 'The first accepted result of a task.'],
  ['copies', 'Copies', 'Results requested from another browser to be compared with the first one.'],
  ['tests', 'Tests', 'Tasks whose answer was already known, used to check browsers.'],
  ['refused', 'Refused', 'Malformed or failed results. The task is given to another browser.']
];
function checks(c: Network['checks']) {
  const box = $('[data-checks]');
  if (!box || !c) return;
  // Shares of a handful of results would mean nothing.
  if (c.results < 200) { $('[data-checks-n]', box)!.textContent = ` (${fmt(c.results)} so far)`; return; }
  const pct = (x: number) => `${fmt(x * 100, 1)}%`;
  $('[data-checks-rows]', box)!.innerHTML = CHECKS.map(([k, name, what]) => `<tr><th scope="row">${name}</th><td>${what}</td><td class="num">${fmt(c.kinds[k]?.results ?? 0)}</td><td class="num">${pct(c.kinds[k]?.share ?? 0)}</td></tr>`).join('');
  $('[data-checks-since]', box)!.textContent = label(c.since);
  $('[data-checks-fresh]', box)!.textContent = pct(c.freshShare);
  $('[data-checks-wait]', box)!.hidden = true;
  document.querySelectorAll<HTMLElement>('[data-checks-table]').forEach(e => { e.hidden = false; });
}

export async function start() {
  const status = $('[data-impact-status]');
  try {
    const r = await fetch(`${API}/v1/network`, { headers: { accept: 'application/json' }, cache: 'no-cache' });
    if (!r.ok) throw new Error(String(r.status));
    const n = await r.json() as Network;
    render(n);
    checks(n.checks);
    devices(n.devices);
    if (status) status.textContent = `Live from api.pagewatt.com, ${new Date(n.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.`;
  } catch (e) {
    console.error('PageWatt impact:', e);
    if (status) status.textContent = 'The live numbers are unavailable right now. Try again in a minute.';
  }
}

