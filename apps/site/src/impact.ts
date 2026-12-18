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
    jobs: Array<{ id: string; name: string; state: string; tasks: number; done: number; results: string; catalog: string }>;
    documents: Array<{ title: string; url: string; total: number; done: number }>;
    samples: Array<{ ref: string; title: string; url: string; text: string; verified: boolean; preview: number[]; at: number }>;
    searchJob: string | null;
    published: { archive: string; item: string; itemUrl: string; configured: boolean; files: Array<{ job: string; name: string; done: number; at: number; bytes: number; url: string }> } | null;
    insights: { donatingSites: number; contributors30Days: number; referenceHours: number; tasksLast7Days: number; perDay7: number; daysToFinish: number | null } }>;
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
  // Older or partial answers (a cached copy from before a field existed): missing lists are empty.
  for (const c of n.causes) {
    c.documents ??= []; c.samples ??= []; c.jobs ??= []; c.searchJob ??= null; c.published ??= null;
    c.insights ??= { donatingSites: 0, contributors30Days: 0, referenceHours: 0, tasksLast7Days: 0, perDay7: 0, daysToFinish: null };
  }
  $('[data-causes]')!.innerHTML = n.causes.map(c => {
    const pct = c.tasks ? Math.round(c.done / c.tasks * 100) : 0;
    const ins = c.insights;
    const books = [...c.documents].sort((a, b) => (b.done / b.total) - (a.done / a.total) || a.title.localeCompare(b.title));
    const complete = books.filter(b => b.done >= b.total).length;
    const mins = ins.referenceHours * 60;
    const fact = (value: string, label: string) => `<div class="impact__fact"><b>${value}</b><span>${label}</span></div>`;
    return `<article class="impact__cause">
      <header class="impact__cause-head">
        <div><span class="card__kicker">Cause · ${esc(c.license)}</span><h3>${esc(c.name)}</h3><p>${esc(c.what)}</p></div>
        <div class="impact__big"><b>${pct}%</b><span>${fmt(c.done)} of ${fmt(c.tasks)} passages</span></div>
      </header>
      <div class="impact__progress impact__progress--big" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="${esc(c.name)}: ${pct}% done"><i style="width:${pct}%"></i></div>
      <div class="impact__facts">
        ${fact(`${fmt(complete)} / ${fmt(books.length)}`, 'books fully indexed')}
        ${fact(fmt(c.verified), 'passages double-checked by a second browser')}
        ${fact(fmt(ins.contributors30Days), 'browsers donated work in the last 30 days')}
        ${fact(fmt(ins.donatingSites), `site${ins.donatingSites === 1 ? '' : 's'} donated their readers' idle time`)}
        ${fact(mins < 60 ? `${fmt(mins, 1)} min` : `${hours(ins.referenceHours)} h`, 'of compute donated (reference device)')}
        ${fact(ins.daysToFinish === null ? (c.done >= c.tasks ? 'Done' : '–') : `~${fmt(ins.daysToFinish)} days`, ins.perDay7 ? `to finish at the last 7 days' pace (${fmt(ins.perDay7)} passages a day)` : 'to finish: no donated work in the last 7 days')}
      </div>
      <h4 class="impact__h4">Passages donated per day, last 30 days</h4>
      <div class="impact__chart impact__chart--small" data-cause-chart role="img" aria-label="Passages done per day for causes, last 30 days"></div>
      ${c.samples.length ? `<h4 class="impact__h4">Examples from the index</h4>
      <p class="impact__muted small">The ${c.samples.length} passages readers' browsers finished most recently. Each one became a list of 384 numbers that captures its meaning; that is what makes search by meaning work.</p>
      <div class="impact__samples">${c.samples.map(x => `<figure class="impact__sample">
        <blockquote>${esc(x.text.startsWith(`${x.title}. `) ? x.text.slice(x.title.length + 2) : x.text)}${x.text.length >= 420 ? '…' : ''}</blockquote>
        <figcaption><span><a href="${esc(x.url)}" rel="noopener">${esc(x.title)}</a> · Project Gutenberg</span>
          <span class="impact__muted">Finished ${new Date(x.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}. ${x.verified ? 'Double-checked by a second browser.' : 'Done by one browser, spot-checked with known answers.'}</span>
          ${x.preview.length ? `<code class="impact__vec">[${x.preview.map(v => v.toFixed(3)).join(', ')}, … 384 numbers]</code>` : ''}</figcaption>
      </figure>`).join('')}</div>` : ''}
      ${c.searchJob ? `<h4 class="impact__h4">Search the books yourself</h4>
      <div class="impact__try" data-try-site="${esc(c.site)}" data-try-job="${esc(c.searchJob)}">
        <p class="impact__muted small">The search box below uses the index readers built. Your question is turned into numbers in your browser (a 23 MB model, downloaded once); nothing you type is sent anywhere.</p>
        <button type="button" class="btn btn--primary btn--sm" data-try>Open the search box</button>
      </div>` : ''}
      <h4 class="impact__h4">Books</h4>
      <ul class="impact__books">${books.map(b => {
        const p = Math.round(b.done / b.total * 100);
        return `<li><a href="${esc(b.url)}" rel="noopener">${esc(b.title)}</a><span class="impact__bar-mini" aria-hidden="true"><i style="width:${p}%"></i></span><span class="impact__muted">${p === 100 ? 'done' : `${fmt(b.done)} / ${fmt(b.total)}`}</span></li>`;
      }).join('')}</ul>
      <h4 class="impact__h4">Where the results go</h4>
      ${publishedBlock(c)}
      <details class="impact__raw"><summary class="small">Live data on PageWatt (${esc(c.license)})</summary>
      ${c.jobs.length ? `<ul class="impact__jobs">${c.jobs.map(j => `<li><span>${esc(j.name)}</span> <span class="impact__muted">${fmt(j.done)} / ${fmt(j.tasks)}</span> <a href="${esc(j.results)}">Vectors (JSON)</a> <a href="${esc(j.catalog)}">Passages (JSON)</a></li>`).join('')}</ul>` : ''}
      </details>
    </article>`;
  }).join('') || '<p>No cause is running right now.</p>';
  document.querySelectorAll<HTMLButtonElement>('[data-try]').forEach(b => b.addEventListener('click', () => {
    const box = b.closest<HTMLElement>('[data-try-site]')!;
    const el = document.createElement('pagewatt-search');
    el.setAttribute('site', box.dataset.trySite!);
    el.setAttribute('job', box.dataset.tryJob!);
    el.setAttribute('placeholder', 'Try “a haunted house at night” or “a boy runs away on a raft”');
    b.replaceWith(el);
    if (!customElements.get('pagewatt-search')) document.head.append(Object.assign(document.createElement('script'), { src: 'https://cdn.pagewatt.com/search.js', defer: true }));
  }, { once: true }));
  const causeChart = $('[data-cause-chart]');
  if (causeChart) chart(causeChart, n.days.map(d => ({ ...d, own: 0, exchange: 0, market: 0, platform: 0 })));
}

export async function start() {
  const status = $('[data-impact-status]');
  try {
    const r = await fetch(`${API}/v1/network`, { headers: { accept: 'application/json' }, cache: 'no-cache' });
    if (!r.ok) throw new Error(String(r.status));
    const n = await r.json() as Network;
    render(n);
    if (status) status.textContent = `Live from api.pagewatt.com, ${new Date(n.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.`;
  } catch (e) {
    console.error('PageWatt impact:', e);
    if (status) status.textContent = 'The live numbers are unavailable right now. Try again in a minute.';
  }
}

/** Where a cause's results are kept outside PageWatt, said plainly: published, about to be, or not yet. */
function publishedBlock(c: Network['causes'][number]): string {
  const p = c.published;
  if (p && p.files.length) {
    const total = p.files.reduce((a, f) => a + f.done, 0);
    const last = Math.max(...p.files.map(f => f.at));
    return `<div class="impact__dest">
      <p><b>Kept by the <a href="${esc(p.itemUrl)}" rel="noopener">Internet Archive</a></b>: ${fmt(total)} passages with their vectors, ${esc(c.license)}, updated ${new Date(last).toLocaleDateString([], { dateStyle: 'medium' })}. Each day with new work, the files are uploaded again. The archive keeps them whether or not PageWatt keeps running.</p>
      <ul class="impact__jobs">${p.files.map(f => `<li><span>${esc(f.name)}</span> <span class="impact__muted">${fmt(f.done)} passages · ${fmt(f.bytes / 1048576, 1)} MB</span> <a href="${esc(f.url)}" rel="noopener">Download</a></li>`).join('')}</ul>
      <p class="impact__muted small">Who uses it: anyone. Project Gutenberg has not adopted it; nothing on their side depends on PageWatt.</p>
    </div>`;
  }
  return `<div class="impact__dest">
    <p>${p?.configured ? `<b>First upload to the <a href="${esc(p.itemUrl)}" rel="noopener">Internet Archive</a> tonight.</b>` : '<b>Not published outside PageWatt yet.</b>'} The results will be kept by the Internet Archive, uploaded automatically each day with new work, under ${esc(c.license)}. Until then they are only on PageWatt's servers (see "Live data on PageWatt" below).</p>
  </div>`;
}

