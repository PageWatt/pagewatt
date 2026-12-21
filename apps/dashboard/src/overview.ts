// Overview: the dashboard's home page. The admin console's overview, scoped to the current organization
// (GET /v1/me/overview): a greeting ("Good morning, Ada", greeting.ts) for the personal organization, "Organization: <name>" otherwise.
// It follows the organization picker. Read-only; money tiles only for roles with billing.view, the
// per-member table only for owners and admins. The platform decides both; this page shows what it gets.

import { greeting } from './greeting.ts';
import type { Ui } from './buy.ts';
import { roleBadge } from './org.ts';

interface Day { day: string; tasks: number; referenceHours: number }
interface Job { site: string; domain: string; id: string; name: string; kind: string; state: string; tasks?: number; done?: number; created?: number }
interface KindStatus { running: number; finished: number; latest: Job | null }
interface Overview {
  at: number; cached: boolean;
  scope: { org: string; label: string; personal: boolean; role: string };
  sites: { total: number; verified: number };
  work: { today: { tasks: number; referenceHours: number }; week: { tasks: number; referenceHours: number }; readers: { todayReferenceHours: number; weekReferenceHours: number }; perDay: Day[] };
  jobs: { active: number; running: Job[]; search: KindStatus; transcript: KindStatus };
  credits: { balance: number; earnedWeek: number; spentWeek: number };
  market: { boughtReferenceHours: number; soldReferenceHours: number; spendUsd?: number; earningsUsd?: number };
  fleet: { devices: number; online: number } | null;
  alerts: { webhookFailures: number; openDisputes?: number; failedCharges?: number; paymentsDue?: number; paymentsToConfirm?: number };
  events: Array<{ at: number; kind: string; title: string; detail: string | null; level: 'ok' | 'warn' | 'info' }>;
  members: Array<{ email: string; role: string; sitesAdded: number; devices: number; devicesOnline: number; fleetTasks24h: number }> | null;
  permissions: { money: boolean; members: boolean };
}

const int = (n: number) => Math.round(n).toLocaleString('en-US');
const hrs = (h: number) => (h === 0 ? '0' : h < 0.1 ? h.toFixed(2) : h < 10 ? h.toFixed(1) : int(h));
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const credits = (n: number) => int(n);
const KIND_LABEL: Record<string, string> = { search: 'Search index', transcript: 'Transcription', images: 'Images', prompt: 'Prompt', other: 'Job' };
/** 2026-12-19 → 19-Dec */
const dayLabel = (d: string) => `${Number(d.slice(8, 10))}-${new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })}`;

export async function overviewPage(ui: Ui, name?: string | null) {
  const { app, api, esc, when } = ui;
  app.innerHTML = '<p class="muted">Loading the overview…</p>';
  const o = await api<Overview>('GET', '/me/overview');
  const w = o.work, a = o.alerts;
  const alertCount = a.webhookFailures + (a.openDisputes ?? 0) + (a.failedCharges ?? 0) + (a.paymentsDue ?? 0) + (a.paymentsToConfirm ?? 0);

  const tile = (label: string, value: string, sub: string, cls = '') =>
    `<div class="tile ov-tile${cls ? ' ' + cls : ''}"><div class="l">${label}</div><div class="n">${value}</div><div class="ov-sub">${sub}</div></div>`;
  const tiles = [
    tile('Tasks done today', int(w.today.tasks), `${int(w.week.tasks)} in 7 days`),
    tile('Compute your readers lent', `${hrs(w.readers.weekReferenceHours)}<span class="ov-unit">h</span>`, `reference hours, 7 days · ${hrs(w.readers.todayReferenceHours)} h today`),
    tile('Active jobs', int(o.jobs.active), o.jobs.active ? 'running or paused, below' : 'nothing running'),
    tile('Credits', credits(o.credits.balance), `+${credits(o.credits.earnedWeek)} earned · −${credits(o.credits.spentWeek)} spent, 7 days`),
    tile('Market, 7 days', `${hrs(o.market.boughtReferenceHours)}<span class="ov-unit">h bought</span>`, `${hrs(o.market.soldReferenceHours)} h sold`),
    ...(o.permissions.money ? [tile('Money, 7 days', usd(o.market.spendUsd ?? 0), `spent · ${usd(o.market.earningsUsd ?? 0)} earned`)] : []),
    ...(o.fleet ? [tile('Private fleet', `${int(o.fleet.online)}<span class="ov-unit">/ ${int(o.fleet.devices)}</span>`, 'devices online now')] : []),
    tile('Alerts', int(alertCount), alertCount ? alertText(o) : 'none', alertCount ? 'warn' : '')
  ].join('');

  app.innerHTML = `
    <h1>${o.scope.personal ? esc(greeting(name)) : `${esc(o.scope.label)} ${roleBadge(o.scope.role)}`}</h1>
    <p class="muted small">${o.scope.personal
      ? 'Your personal account: your own sites, devices, credits and spending.'
      : `Numbers for this organization only. Switch organization in the picker at the top to see another.`}
      ${o.sites.total ? `${int(o.sites.verified)} of ${int(o.sites.total)} site${o.sites.total > 1 ? 's' : ''} verified.` : ''}
      <span title="${esc(new Date(o.at).toISOString())}">Updated ${esc(new Date(o.at).toLocaleTimeString())}${o.cached ? ' (refreshes every minute)' : ''}.</span></p>
    <div class="ov-actions" aria-label="Start here">
      <a class="action" href="/sites" data-nav><b>Run a task on my site</b><span>${o.sites.total ? 'Open a site, then <i>Workloads</i>: search index, transcripts, alt text…' : 'Add and verify a site, then choose a task to be processed by its readers.'}</span><em>Sites →</em></a>
      <a class="action" href="/buy" data-nav><b>Buy compute</b><span>Run a job on public data with readers' idle capacity. You set the maximum price and pay only for accepted work.</span><em>Buy compute →</em></a>
      <a class="action" href="/sell-capacity" data-nav><b>Sell idle capacity</b><span>Idle readers of a site, or your own devices, can process buyers' work. Buyers pay the seller directly.</span><em>Sell capacity →</em></a>
    </div>
    <div class="tiles ov-tiles">${tiles}</div>
    <div class="card">
      <h2>Tasks done for your jobs, last 14 days</h2>
      ${chart(o.work.perDay, esc)}
    </div>
    <div class="ov-cols">
      <div class="card">
        <h2>Running jobs</h2>
        ${o.jobs.running.length ? `<table><tr><th>Job</th><th>Site</th><th>Progress</th></tr>
          ${o.jobs.running.map(j => {
            const pct = j.tasks ? Math.round((j.done ?? 0) / j.tasks * 100) : 0;
            return `<tr><td><b>${esc(j.name)}</b><div class="small muted">${esc(KIND_LABEL[j.kind] ?? 'Job')}${j.state !== 'active' ? ` · ${esc(j.state)}` : ''}</div></td>
              <td><a href="/sites/${esc(j.site)}" data-nav>${esc(j.domain)}</a></td>
              <td><div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="${esc(j.name)} progress"><i style="width:${pct}%"></i></div>
                <div class="small muted">${int(j.done ?? 0)} of ${int(j.tasks ?? 0)} tasks</div></td></tr>`;
          }).join('')}</table>`
          : '<p class="muted">No job is running.</p>'}
        <h3>Search and transcripts</h3>
        <ul class="ov-status">
          ${kindLine('Search index', o.jobs.search, esc)}
          ${kindLine('Transcription', o.jobs.transcript, esc)}
        </ul>
      </div>
      <div class="card">
        <h2>Recent events</h2>
        ${o.events.length ? `<ul class="ov-events">${o.events.map(e => `<li>
            <span class="badge${e.level === 'ok' ? ' ok' : e.level === 'warn' ? ' warn' : ''}">${esc(e.kind)}</span>
            <div><div>${esc(e.title)}</div>${e.detail ? `<div class="small muted">${esc(e.detail)}</div>` : ''}<div class="small muted">${esc(when(e.at))}</div></div></li>`).join('')}</ul>`
          : `<p class="muted">There are no events yet. Finished jobs and failed webhooks are listed here${o.permissions.money ? ', with payments' : ''}.</p>`}
        ${o.permissions.money ? '<p class="small"><a href="/billing" data-nav>Billing</a></p>' : ''}
      </div>
    </div>
    ${o.members ? `<div class="card">
      <h2>Members</h2>
      <p class="small muted">Contribution of each member to this organization. Spending is billed to the organization, not to members.</p>
      <table><tr><th>Member</th><th>Role</th><th class="num">Sites added</th><th class="num">Devices online</th><th class="num">Fleet tasks, 24 h</th></tr>
        ${o.members.map(m => `<tr><td>${esc(m.email)}</td><td>${roleBadge(m.role)}</td><td class="num">${int(m.sitesAdded)}</td>
          <td class="num">${int(m.devicesOnline)} / ${int(m.devices)}</td><td class="num">${int(m.fleetTasks24h)}</td></tr>`).join('')}</table>
    </div>` : ''}`;
  bindChart(app, w => drawChart(o.work.perDay, esc, w));
}

function alertText(o: Overview): string {
  const a = o.alerts, out: string[] = [];
  if (a.webhookFailures) out.push(`${a.webhookFailures} webhook failure${a.webhookFailures > 1 ? 's' : ''} (7 days)`);
  if (a.openDisputes) out.push(`${a.openDisputes} open dispute${a.openDisputes > 1 ? 's' : ''}`);
  if (a.failedCharges) out.push(`${a.failedCharges} failed charge${a.failedCharges > 1 ? 's' : ''}`);
  if (a.paymentsDue) out.push(`${a.paymentsDue} payment${a.paymentsDue > 1 ? 's' : ''} to make (Billing)`);
  if (a.paymentsToConfirm) out.push(`${a.paymentsToConfirm} payment${a.paymentsToConfirm > 1 ? 's' : ''} to confirm (Billing)`);
  return out.join(' · ');
}

function kindLine(label: string, k: KindStatus, esc: Ui['esc']): string {
  const latest = k.latest;
  const state = !latest ? 'none yet'
    : latest.state === 'done' ? 'ready'
    : latest.state === 'active' || latest.state === 'preparing' ? `building${latest.tasks ? ` (${Math.round((latest.done ?? 0) / latest.tasks * 100)}%)` : ''}`
    : latest.state;
  return `<li><b>${label}</b>: ${esc(state)}${latest ? ` · <a href="/sites/${esc(latest.site)}" data-nav>${esc(latest.domain)}</a>` : ''}
    <span class="small muted">${k.running} running, ${k.finished} finished recently</span></li>`;
}

// ---- Chart: one series (tasks per day), thin bars, hover/focus tooltip, table fallback ----

/** The bars, drawn at the width they are shown at, so that the text keeps its size in narrow and wide windows. */
function drawChart(days: Day[], esc: Ui['esc'], W: number): string {
  const H = 180, L = 40, R = 8, T = 10, B = 24;
  const max = Math.max(0, ...days.map(d => d.tasks));
  const step = niceStep(Math.max(1, max / 3)), top = Math.max(step, Math.ceil(max / step) * step);
  const cw = (W - L - R) / days.length, bw = Math.min(14, cw * 0.5);
  const y = (v: number) => T + (H - T - B) * (1 - v / top);
  const every = Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor((W - L - R) / 56))));
  let svg = '';
  for (let v = 0; v <= top + 1e-9; v += step)
    svg += `<line class="ov-grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="ov-axis" x="${L - 6}" y="${y(v) + 3.5}" text-anchor="end">${esc(compact(v))}</text>`;
  days.forEach((d, i) => {
    const x = L + i * cw, h = (H - T - B) - (y(d.tasks) - T), bx = x + (cw - bw) / 2, base = H - B;
    const r = Math.min(4, h, bw / 2);
    // Rounded top, square foot on the baseline.
    const bar = h > 0 ? `<path class="ov-bar" d="M${bx},${base} V${base - h + r} Q${bx},${base - h} ${bx + r},${base - h} H${bx + bw - r} Q${bx + bw},${base - h} ${bx + bw},${base - h + r} V${base} Z"/>` : '';
    const tip = `${dayLabel(d.day)}: ${int(d.tasks)} task${d.tasks === 1 ? '' : 's'}, ${hrs(d.referenceHours)} reference h`;
    svg += `<g class="ov-col" tabindex="0" role="img" aria-label="${esc(tip)}" data-tip="${esc(tip)}"><rect class="ov-hit" x="${x}" y="${T}" width="${cw}" height="${H - T - B}"/>${bar}</g>`;
    if ((days.length - 1 - i) % every === 0) svg += `<text class="ov-axis" x="${x + cw / 2}" y="${H - 7}" text-anchor="middle">${esc(dayLabel(d.day))}</text>`;
  });
  return `<svg viewBox="0 0 ${W} ${H}" role="group" aria-label="Tasks done per day, last 14 days">${svg}</svg>`;
}
function chart(days: Day[], esc: Ui['esc']): string {
  return `<div class="ov-chart">
      <div class="ov-plot"></div>
      <div class="ov-tip" role="status" hidden></div>
    </div>
    <details class="ov-table"><summary class="small">Show as a table</summary>
      <table><tr><th>Day (UTC)</th><th class="num">Tasks</th><th class="num">Reference hours</th></tr>
      ${days.map(d => `<tr><td>${esc(dayLabel(d.day))}</td><td class="num">${int(d.tasks)}</td><td class="num">${hrs(d.referenceHours)}</td></tr>`).join('')}</table>
    </details>`;
}

function bindChart(root: HTMLElement, draw: (width: number) => string) {
  const box = root.querySelector<HTMLElement>('.ov-chart');
  const tip = box?.querySelector<HTMLElement>('.ov-tip');
  if (!box || !tip) return;
  const show = (g: SVGGElement) => {
    tip.textContent = g.dataset.tip ?? '';
    tip.hidden = false;
    const b = box.getBoundingClientRect(), r = g.getBoundingClientRect();
    const left = Math.min(Math.max(r.left - b.left + r.width / 2, 70), b.width - 70);
    tip.style.left = `${left}px`;
    box.querySelectorAll('.ov-col.on').forEach(x => x.classList.remove('on'));
    g.classList.add('on');
  };
  const hide = () => { tip.hidden = true; box.querySelectorAll('.ov-col.on').forEach(x => x.classList.remove('on')); };
  const plot = box.querySelector<HTMLElement>('.ov-plot')!;
  let width = 0;
  const render = () => {
    const w = Math.round(plot.clientWidth);
    if (!w || w === width) return;
    width = w; hide();
    plot.innerHTML = draw(w);
    plot.querySelectorAll<SVGGElement>('.ov-col').forEach(g => {
      g.addEventListener('pointerenter', () => show(g));
      g.addEventListener('focus', () => show(g));
      g.addEventListener('blur', hide);
    });
  };
  render();
  new ResizeObserver(render).observe(plot);
  box.addEventListener('pointerleave', hide);
}

function niceStep(raw: number): number {
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}
const compact = (v: number) => (v >= 1e6 ? `${+(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${+(v / 1e3).toFixed(1)}k` : String(Math.round(v)));
