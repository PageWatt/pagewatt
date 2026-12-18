// pagewatt.com/impact/: the hosted network's public numbers, from GET /v1/network (counts only).

const API = 'https://api.pagewatt.com';
const $ = <T extends Element = HTMLElement>(s: string, root: ParentNode = document) => root.querySelector<T>(s);
const fmt = (n: number, d = 0) => n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });
const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

interface Day { day: string; own: number; cause: number; exchange: number; market: number; platform: number }
interface Network {
  at: number;
  total: { tasks: number; referenceHours: number; byPurpose: Record<string, { tasks: number; referenceHours: number }> };
  days: Day[];
  contributors: { last30Days: number };
  sites: { contributing30Days: number };
  causes: Array<{ site: string; name: string; what: string; license: string; tasks: number; done: number; verified: number;
    jobs: Array<{ id: string; name: string; state: string; tasks: number; done: number; results: string; catalog: string }> }>;
}

const PURPOSES: Array<[keyof Omit<Day, 'day'>, string, string]> = [
  ['own', 'Own sites', "Work for the site the reader was on: its search index, transcripts, alt text."],
  ['cause', 'Causes', 'Idle capacity donated to open-data causes.'],
  ['exchange', 'Exchange', 'Idle capacity lent to another site for credits.'],
  ['market', 'Market', 'Capacity sold to a buyer, at the market price.'],
  ['platform', 'Platform share', "1 task in 100, for PageWatt's own public-data jobs."]
];

const hours = (h: number) => h < 10 ? fmt(h, 2) : fmt(h, h < 100 ? 1 : 0);
const total = (d: Day) => d.own + d.cause + d.exchange + d.market + d.platform;
const label = (day: string) => new Date(day + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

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
  set('causeTasks', fmt(n.total.byPurpose.cause?.tasks ?? 0));
  set('contributors', fmt(n.contributors.last30Days));
  set('sites', fmt(n.sites.contributing30Days));
  chart($('[data-chart]')!, n.days);
  $('[data-days]')!.innerHTML = [...n.days].reverse().map(d => `<tr><td>${label(d.day)}</td>${PURPOSES.map(([k]) => `<td class="num">${fmt(d[k])}</td>`).join('')}</tr>`).join('');
  const unit = $('[data-unit]'); if (unit) unit.textContent = h < 1 ? 'Reference minutes' : 'Reference hours';
  $('[data-purposes]')!.innerHTML = PURPOSES.map(([k, name, what]) => {
    const b = n.total.byPurpose[k] ?? { tasks: 0, referenceHours: 0 };
    return `<tr><th scope="row">${name}</th><td>${what}</td><td class="num">${fmt(b.tasks)}</td><td class="num">${h < 1 ? fmt(b.referenceHours * 60, 1) : hours(b.referenceHours)}</td></tr>`;
  }).join('');
  $('[data-causes]')!.innerHTML = n.causes.map(c => {
    const pct = c.tasks ? Math.round(c.done / c.tasks * 100) : 0;
    return `<article class="card impact__cause">
      <span class="card__kicker">Cause · ${esc(c.license)}</span>
      <h3>${esc(c.name)}</h3>
      <p>${esc(c.what)}</p>
      <div class="impact__progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="${esc(c.name)} progress"><i style="width:${pct}%"></i></div>
      <p class="impact__meta"><b>${fmt(c.done)}</b> of ${fmt(c.tasks)} passages done (${pct}%)${c.verified ? `, ${fmt(c.verified)} double-checked by a second browser` : ''}.</p>
      ${c.jobs.length ? `<ul class="impact__jobs">${c.jobs.map(j => `<li><span>${esc(j.name)}</span> <span class="impact__muted">${fmt(j.done)} / ${fmt(j.tasks)}</span> <a href="${esc(j.results)}">Results</a> <a href="${esc(j.catalog)}">Passages</a></li>`).join('')}</ul>` : ''}
    </article>`;
  }).join('') || '<p>No cause is running right now.</p>';
}

export async function start() {
  const status = $('[data-impact-status]');
  try {
    const r = await fetch(`${API}/v1/network`, { headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(String(r.status));
    const n = await r.json() as Network;
    render(n);
    if (status) status.textContent = `Live from api.pagewatt.com, ${new Date(n.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.`;
  } catch {
    if (status) status.textContent = 'The live numbers are unavailable right now. Try again in a minute.';
  }
}
