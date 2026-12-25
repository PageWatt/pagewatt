// PageWatt admin console (SPEC §9). Plain DOM, no framework. Every call goes to /api/* on this
// origin; the admin Worker checks Cloudflare Access and adds the admin token server-side.
//
// Only the Overview and Market pages refresh by themselves (every 15 s, and only while the
// tab is visible). Every other page loads once and has a Refresh button.

import { DataTable, type Column } from './data-table.ts';

type Any = any; // API responses are plain JSON; each page reads the fields it shows.

const $app = document.getElementById('app')!;
const $side = document.getElementById('side')!;
const $status = document.getElementById('status')!;
const $who = document.getElementById('who')!;

// ---- Helpers ----

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }
async function api<T = Any>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, {
    method, credentials: 'same-origin',
    headers: { 'x-pagewatt': 'admin', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await r.json().catch(() => ({})) as Any;
  if (!r.ok) throw new ApiError(r.status, data.error ?? (data.errors ?? []).join('; ') ?? `Error ${r.status}`);
  return data as T;
}

const nf = (n: number, digits = 0) => (Number.isFinite(n) ? n : 0).toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
const num = (n: number | null | undefined) => (n === null || n === undefined ? '—' : nf(n, Math.abs(n) < 10 && n % 1 ? 1 : 0));
/** Reference seconds of work (1 credit = 1 s on the reference laptop), in the largest sensible unit. */
function dur(s: number | null | undefined): [string, string] {
  if (s === null || s === undefined) return ['—', ''];
  if (s >= 3600) return [nf(s / 3600, s >= 36000 ? 0 : 1), 'h'];
  if (s >= 60) return [nf(s / 60, s >= 600 ? 0 : 1), 'min'];
  return [nf(s, s && s < 10 ? 1 : 0), 's'];
}
const durText = (s: number | null | undefined) => dur(s).join(' ').trim();
function usd(n: number | null | undefined, digits?: number) {
  if (n === null || n === undefined) return '—';
  const d = digits ?? (n !== 0 && Math.abs(n) < 0.01 ? 6 : n !== 0 && Math.abs(n) < 1 ? 4 : 2);
  return `$${nf(n, d)}`;
}
const pct = (f: number, digits = 1) => `${nf(f * 100, digits)}%`;
const when = (t: number | null | undefined) => (t ? new Date(t).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const time = (t: number) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
function ago(t: number | null | undefined) {
  if (!t) return '—';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
const short = (s: string, n = 8) => (s.length > n + 2 ? `${s.slice(0, n)}…` : s);
const badge = (text: string, kind = '') => `<span class="badge ${kind}">${esc(text)}</span>`;
const STATE_KIND: Record<string, string> = { active: 'ok', live: 'ok', open: 'ok', trusted: 'ok', done: 'info', verified: 'ok', review: 'warn', paused: 'warn', preparing: 'info', new: 'info', blocked: 'crit', killed: 'crit', rejected: 'crit', failed: 'crit', cancelled: '', spent: 'info', expired: '' };
const stateBadge = (s: string) => `<span class="badge dot ${STATE_KIND[s] ?? ''}">${esc(s)}</span>`;
const kpi = (label: string, value: string, unit = '', sub = '', cls = '') =>
  `<div class="kpi ${cls}"><div class="label">${label}</div><div class="value">${value}${unit ? `<span class="unit">${unit}</span>` : ''}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;
const kpiDur = (label: string, s: number | null | undefined, sub = '') => { const [v, u] = dur(s); return kpi(label, v, u ? `${u} ref.` : '', sub); };
const panel = (title: string, body: string, opts: { hint?: string; foot?: string; flush?: boolean; actions?: string } = {}) =>
  `<section class="panel"><div class="panel-head"><h2>${title}</h2>${opts.actions ?? (opts.hint ? `<span class="hint">${opts.hint}</span>` : '')}</div>
   <div class="panel-body ${opts.flush ? 'flush' : ''}">${body}</div>${opts.foot ? `<div class="panel-foot">${opts.foot}</div>` : ''}</section>`;
const empty = (title: string, text = '') => `<div class="empty"><b>${esc(title)}</b>${esc(text)}</div>`;
function table(head: Array<string | [string, string]>, rows: string[][], emptyMsg: [string, string?] = ['Nothing here yet']) {
  if (!rows.length) return empty(...emptyMsg);
  const th = head.map(h => (Array.isArray(h) ? `<th class="${h[1]}">${h[0]}</th>` : `<th>${h}</th>`)).join('');
  const cls = head.map(h => (Array.isArray(h) ? h[1] : ''));
  return `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${rows.map(r => `<tr>${r.map((c, i) => `<td class="${cls[i] ?? ''}">${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
const siteLink = (id: string, domain?: string | null) => `<a href="#/sites/${esc(id)}">${esc(domain || id)}</a>${domain && domain !== id ? `<span class="sub mono">${esc(id)}</span>` : ''}`;

// ---- Modes and charts ----

const MODES = ['own', 'exchange', 'market', 'platform'] as const;
const MODE_LABEL: Record<string, string> = { own: 'Own visitors', exchange: 'Exchange', market: 'Market', platform: 'Platform share' };
const MODE_COLOR: Record<string, string> = { own: 'var(--s1)', exchange: 'var(--s2)', market: 'var(--s3)', platform: 'var(--s4)' };
const legend = (keys: readonly string[], labels = MODE_LABEL, colors = MODE_COLOR) =>
  `<div class="legend">${keys.map(k => `<span><i style="background:${colors[k]}"></i>${esc(labels[k] ?? k)}</span>`).join('')}</div>`;

/** Chart dates: 2026-12-19 → 19-Dec (other labels stay as they are). */
const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const dayMonth = (s: string) => s.replace(/^\d{4}-(\d\d)-(\d\d)/, (_, m, d) => `${Number(d)}-${MONTHS[Number(m) - 1]}`);

/**
 * Vertical stacked bars, one column per x label. Thin bars, 2 px gaps between segments, a hover
 * tooltip per column (data-tip). `fmt` formats values for the axis and tooltip.
 */
function bars(cols: Array<{ label: string; values: Record<string, number> }>, keys: readonly string[], fmt: (n: number) => string, colors = MODE_COLOR, labels = MODE_LABEL) {
  if (!cols.length) return empty('No data for this period');
  cols = cols.map(c => ({ ...c, label: dayMonth(c.label) }));
  const id = String(++chartId);
  charts.set(id, W => drawBars(cols, keys, fmt, colors, labels, W));
  return `<bar-chart data-id="${id}"></bar-chart>`;
}
function drawBars(cols: Array<{ label: string; values: Record<string, number> }>, keys: readonly string[], fmt: (n: number) => string, colors: Record<string, string>, labels: Record<string, string>, W: number) {
  const H = 190, L = 48, B = 22, T = 8, R = 8;
  const max = Math.max(...cols.map(c => keys.reduce((s, k) => s + (c.values[k] ?? 0), 0)), 0);
  if (max <= 0) return empty('No work recorded in this period');
  const whole = cols.every(c => keys.every(k => Number.isInteger(c.values[k] ?? 0)));
  const unit = fmt !== durText ? 1 : max >= 3600 ? 3600 : max >= 60 ? 60 : 1; // round minutes or hours on a time axis
  const step = Math.max(niceStep(max / 4 / unit) * unit, whole ? 1 : 0), top = Math.ceil(max / step) * step;
  const y = (v: number) => T + (H - T - B) * (1 - v / top);
  const cw = (W - L - R) / cols.length, bw = Math.max(1, Math.min(28, cw * 0.62));
  let svg = '';
  for (let v = 0; v <= top + 1e-9; v += step) svg += `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 6}" y="${y(v) + 3.5}" text-anchor="end">${esc(fmt(v))}</text>`;
  const every = Math.ceil(cols.length / Math.max(2, Math.floor((W - L - R) / (cols[0]!.label.length > 6 ? 84 : 56))));
  cols.forEach((c, i) => {
    const x = L + i * cw + (cw - bw) / 2;
    let acc = 0, segs = '';
    const parts = keys.filter(k => (c.values[k] ?? 0) > 0);
    parts.forEach((k, j) => {
      const v = c.values[k]!, y0 = y(acc), y1 = y(acc + v);
 const h = Math.max(1, y0 - y1 - (j > 0 ? 2 : 0)); // 2 px surface gap between segments
      segs += `<rect x="${x}" y="${y1}" width="${bw}" height="${h}" rx="${j === parts.length - 1 ? 2 : 0}" fill="${colors[k]}"/>`;
      acc += v;
    });
    const tip = `<b>${esc(c.label)}</b>${keys.filter(k => c.values[k]).map(k => `<div><i style="background:${colors[k]}"></i>${esc(labels[k] ?? k)}: ${esc(fmt(c.values[k]!))}</div>`).join('')}`;
    svg += `<g class="col" data-tip="${esc(tip)}"><rect class="hit" x="${L + i * cw}" y="${T}" width="${cw}" height="${H - T - B}"/>${segs}</g>`;
    if (i % every === 0) svg += `<text x="${L + i * cw + cw / 2}" y="${H - 6}" text-anchor="middle">${esc(c.label)}</text>`;
  });
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Bar chart">${svg}</svg>`;
}
/** Rows by day with the days between the first and the last that have none (no work, no new site) added as empty. */
function everyDay(rows: Any[], blank: Any): Any[] {
  if (!rows.length) return rows;
  const byDay = new Map(rows.map(r => [r.day, r])), out: Any[] = [];
  for (let t = Date.parse(rows[0].day); t <= Date.parse(rows.at(-1).day); t += 864e5) { const day = new Date(t).toISOString().slice(0, 10); out.push(byDay.get(day) ?? { ...blank, day }); }
  return out;
}

/** The same for the market's hours with sales. */
function everyHour(rows: Any[]): Any[] {
  if (!rows.length) return rows;
  const byHour = new Map(rows.map(r => [r.hour, r])), at = [...byHour.keys()] as number[], out: Any[] = [];
  for (let t = Math.min(...at); t <= Math.max(...at); t += 3_600_000) out.push(byHour.get(t) ?? { hour: t, usd: 0 });
  return out;
}

/** Charts are drawn at the width they are shown at, so their text keeps its size in narrow and full-width panels. */
let chartId = 0;
const charts = new Map<string, (width: number) => string>();
customElements.define('bar-chart', class extends HTMLElement {
  private width = 0;
  private watch = new ResizeObserver(() => this.draw());
  connectedCallback() { this.watch.observe(this); this.draw(); }
  disconnectedCallback() { this.watch.disconnect(); charts.delete(this.dataset.id!); }
  private draw() {
    const w = Math.round(this.clientWidth);
    if (!w || w === this.width) return;
    this.width = w;
    this.innerHTML = charts.get(this.dataset.id!)?.(w) ?? '';
  }
});
function niceStep(raw: number) {
  if (raw <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}
const $tip = document.createElement('div');
$tip.className = 'tip'; $tip.hidden = true; document.body.appendChild($tip);
document.addEventListener('mousemove', e => {
  const g = (e.target as Element).closest?.('[data-tip]') as HTMLElement | null;
  if (!g) { $tip.hidden = true; return; }
  $tip.innerHTML = g.dataset.tip!;
  $tip.hidden = false;
  const r = $tip.getBoundingClientRect();
  $tip.style.left = `${Math.min(e.clientX + 14, innerWidth - r.width - 8)}px`;
  $tip.style.top = `${Math.max(8, e.clientY - r.height - 10)}px`;
});

// ---- Modal and toast ----

function confirmAction(o: { title: string; body: string; confirm: string; danger?: boolean; note?: boolean | 'required' }): Promise<{ note: string; fields: Record<string, string | boolean> } | null> {
  return new Promise(resolve => {
    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal" role="dialog" aria-modal="true"><h3>${esc(o.title)}</h3><div class="body">${o.body}
      ${o.note ? `<div class="field" style="margin-top:12px"><label for="note">Note for the audit log${o.note === 'required' ? '' : ' (optional)'}</label><textarea id="note" maxlength="500" placeholder="Why"></textarea></div>` : ''}</div>
      <div class="foot"><button data-x="cancel">Cancel</button><button data-x="ok" class="${o.danger ? 'danger' : 'primary'}">${esc(o.confirm)}</button></div></div>`;
    document.body.appendChild(bg);
    const note = bg.querySelector('textarea');
    const done = (v: { note: string; fields: Record<string, string | boolean> } | null) => { bg.remove(); document.removeEventListener('keydown', key); resolve(v); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') done(null); };
    document.addEventListener('keydown', key);
    bg.addEventListener('click', e => {
      const x = (e.target as HTMLElement).dataset.x;
      if (e.target === bg || x === 'cancel') done(null);
      if (x === 'ok') {
        const text = note?.value.trim() ?? '';
        if (o.note === 'required' && !text) { note!.focus(); return; }
        const fields: Record<string, string | boolean> = {};
        bg.querySelectorAll<HTMLInputElement>('input[id], textarea[id]').forEach(i => { fields[i.id] = i.type === 'checkbox' ? i.checked : i.value; });
        done({ note: text, fields });
      }
    });
    (note ?? bg.querySelector<HTMLButtonElement>('[data-x=ok]'))!.focus();
  });
}
let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(text: string, err = false) {
  document.querySelector('.toast')?.remove();
  const t = document.createElement('div');
  t.className = `toast ${err ? 'err' : ''}`; t.textContent = text;
  document.body.appendChild(t);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.remove(), 4000);
}
/** Runs a control after confirmation; reloads the page on success. */
async function act(o: Parameters<typeof confirmAction>[0], run: (note: string) => Promise<unknown>, ok: string) {
  const c = await confirmAction(o);
  if (!c) return;
  try { await run(c.note); toast(ok); void route(); }
  catch (e) { toast((e as Error).message, true); }
}

// ---- Navigation ----

const ICONS: Record<string, string> = {
  overview: '<path d="M3 13h4v8H3zM10 9h4v12h-4zM17 4h4v17h-4z"/>',
  growth: '<path d="M3 20h18"/><path d="M4 16l5-5 4 3 7-9"/><path d="M16 5h4v4"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 5a3.5 3.5 0 0 1 0 6.5M18 14.5a6.5 6.5 0 0 1 3.5 5.5"/>',
  orgs: '<path d="M4 21V4h10v17M14 9h6v12M2 21h20M8 8h2M8 12h2M8 16h2M17 13h.01M17 17h.01"/>',
  devices: '<rect x="2" y="4" width="14" height="10" rx="1.5"/><path d="M6 18h6M9 14v4"/><rect x="17" y="9" width="5" height="10" rx="1"/>',
  network: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  work: '<path d="M4 6h16M4 12h16M4 18h10"/><path d="M18 16l2 2 3-4"/>',
  market: '<path d="M3 17l5-6 4 4 8-9"/><path d="M15 6h5v5"/>',
  money: '<rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/>',
  review: '<path d="M9 11l2 2 4-4"/><rect x="4" y="3" width="16" height="18" rx="2"/>',
  demos: '<path d="M4 5h16v11H4z"/><path d="M10 8.5l4 2.5-4 2.5z"/><path d="M8 20h8"/>',
  sites: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/>',
  controls: '<path d="M5 4v16M12 4v16M19 4v16"/><circle cx="5" cy="9" r="2"/><circle cx="12" cy="15" r="2"/><circle cx="19" cy="7" r="2"/>',
  alerts: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  messages: '<path d="M3 6h18v12H3z"/><path d="M3 7l9 7 9-7"/>',
  audit: '<path d="M6 3h9l4 4v14H6z"/><path d="M9 12h7M9 16h7M9 8h3"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5M12 7v5l3 2"/>',
  speed: '<path d="M4 17a8 8 0 1 1 16 0"/><path d="M12 17l4-6"/>'
};
const NAV: Array<[string, Array<[string, string]>]> = [
  ['Monitor', [['overview', 'Overview'], ['growth', 'Growth'], ['network', 'Network'], ['work', 'Work & quality'], ['market', 'Market'], ['money', 'Money']]],
  ['Directory', [['users', 'Users'], ['orgs', 'Organizations'], ['devices', 'Devices'], ['speed', 'Speed tests'], ['sites', 'Websites'], ['demos', 'Demo sites']]],
  ['Operate', [['review', 'Review queue'], ['messages', 'Messages'], ['controls', 'Controls'], ['alerts', 'Alerts']]],
  ['Records', [['audit', 'Audit log'], ['history', 'History']]]
];
const counts = { review: 0, alerts: 0, critical: false };
function renderNav(current: string) {
  $side.innerHTML = NAV.map(([group, items]) => `<h6>${group}</h6>${items.map(([id, label]) => {
    const n = id === 'review' ? counts.review : id === 'alerts' ? counts.alerts : 0;
    return `<a href="#/${id}" class="${current === id ? 'active' : ''}"><svg viewBox="0 0 24 24">${ICONS[id]}</svg>${label}${n ? `<span class="count ${id === 'alerts' && counts.critical ? 'crit' : ''}">${n}</span>` : ''}</a>`;
  }).join('')}`).join('') + '<div class="foot">Behind Cloudflare Access. Every control is written to the audit log.</div>';
}
function renderStatus(o: Any) {
  if (!o) return;
  const s = o.switches;
  const [cls, text] = s.paused ? ['crit', 'Global pause'] : s.marketPaused ? ['warn', 'Market paused']
    : s.stoppedSites ? ['warn', `${s.stoppedSites} site${s.stoppedSites > 1 ? 's' : ''} stopped`] : ['', 'Running'];
  $status.innerHTML = `<a href="#/controls" class="pill ${cls}" title="${esc(text)}">${esc(text)}</a>`;
  counts.review = o.reviewWaiting ?? 0;
  counts.alerts = (o.alerts ?? []).filter((a: Any) => a.level !== 'info').length;
  counts.critical = (o.alerts ?? []).some((a: Any) => a.level === 'critical');
}
const $menu = document.getElementById('menu')!;
$menu.onclick = () => { const open = document.body.classList.toggle('nav-open'); $menu.setAttribute('aria-expanded', String(open)); };
document.getElementById('scrim')!.onclick = () => { document.body.classList.remove('nav-open'); $menu.setAttribute('aria-expanded', 'false'); };

// ---- Theme: light, dark or system (index.html applies the saved choice before first paint) ----
const THEME_KEY = 'pw-admin-theme';
const THEMES: Array<[string, string, string]> = [
  ['light', 'Light', '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'],
  ['dark', 'Dark', '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>'],
  ['system', 'System default', '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>']
];
function renderTheme() {
  let current = 'system';
  try { current = localStorage.getItem(THEME_KEY) ?? 'system'; } catch { /* storage blocked */ }
  const $t = document.getElementById('theme')!;
  $t.innerHTML = THEMES.map(([id, label, icon]) => `<button type="button" data-theme-set="${id}" class="${current === id ? 'on' : ''}" title="${label} theme" aria-label="${label} theme" aria-pressed="${current === id}"><svg viewBox="0 0 24 24">${icon}</svg></button>`).join('');
  $t.querySelectorAll<HTMLButtonElement>('[data-theme-set]').forEach(b => (b.onclick = () => {
    const t = b.dataset.themeSet!;
    try { if (t === 'system') localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, t); } catch { /* not remembered */ }
    if (t === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
    renderTheme();
  }));
}
renderTheme();

function head(title: string, intro: string, opts: { live?: boolean; at?: number; actions?: string } = {}) {
  const upd = opts.at ? `<span class="updated ${opts.live ? (document.hidden ? 'paused' : 'live') : ''}" title="${opts.live ? 'Refreshes every 15 s while this tab is visible' : 'Loaded once: press Refresh for new numbers'}">${opts.live ? 'Live · ' : ''}updated ${time(opts.at)}</span>` : '';
  return `<div class="crumbs">PageWatt admin</div><div class="page-head"><div><h1>${title}</h1><p>${intro}</p></div>
    <div class="actions">${upd}${opts.actions ?? ''}<button data-refresh>Refresh</button></div></div>`;
}

// ---- Routing and polling ----

const LIVE = new Set(['overview', 'market']);
let timer: ReturnType<typeof setTimeout> | undefined;
let page = 'overview';
let lastOverview: Any = null;
let prevTasks: { at: number; tasks: number; day: string } | null = null;
let rate: number | null = null;

async function route() {
  clearTimeout(timer);
  document.body.classList.remove('nav-open');
  $menu.setAttribute('aria-expanded', 'false');
  const [, p = 'overview', arg] = location.hash.replace(/^#/, '').split('/');
  page = p;
  renderNav(p);
  try {
    if (p === 'overview') await overviewPage();
    else if (p === 'growth') await growthPage();
    else if (p === 'users' || p === 'orgs' || p === 'devices') await listPage(p);
    else if (p === 'network') await networkPage();
    else if (p === 'work') await workPage();
    else if (p === 'market') await marketPage();
    else if (p === 'money') await moneyPage();
    else if (p === 'review') await reviewPage();
    else if (p === 'messages') await messagesPage();
    else if (p === 'speed') await speedPage();
    else if (p === 'sites' && arg) await sitePage(decodeURIComponent(arg));
    else if (p === 'sites') await listPage('sites');
    else if (p === 'demos') await demosPage();
    else if (p === 'controls') await controlsPage();
    else if (p === 'alerts') await alertsPage();
    else if (p === 'audit') await auditPage();
    else if (p === 'history') await historyPage();
    else { location.hash = '#/overview'; return; }
  } catch (e) {
    $app.innerHTML = `${head('Something went wrong', '')}<div class="error-box">${esc((e as Error).message)}</div>`;
  }
  $app.querySelector('[data-refresh]')?.addEventListener('click', () => void route());
  renderNav(p);
  if (LIVE.has(p) && !document.hidden) timer = setTimeout(() => void route(), 15_000);
}
window.addEventListener('hashchange', () => void route());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearTimeout(timer); document.querySelectorAll('.updated.live').forEach(e => e.classList.replace('live', 'paused')); }
  else if (LIVE.has(page)) void route();
});

// ---- Overview (§9.1) ----

async function overviewPage() {
  const [o, ctl] = await Promise.all([api('GET', '/overview'), api('GET', '/controls').catch(() => null)]);
  lastOverview = o; renderStatus(o);
  const b = ctl?.budget as Any;
  const t = o.today, c = o.contributors, m = o.market;
  if (prevTasks && prevTasks.day === o.day && o.at > prevTasks.at && t.tasks >= prevTasks.tasks) rate = (t.tasks - prevTasks.tasks) / ((o.at - prevTasks.at) / 60_000);
  prevTasks = { at: o.at, tasks: t.tasks, day: o.day };
  const minutes = (o.at - Date.parse(`${o.day}T00:00:00Z`)) / 60_000;
  const mix = MODES.filter(k => t.byMode[k].tasks > 0);
  const switches = o.switches.paused
    ? `<div class="notice crit"><b>Global pause is on.</b> No contributor gets any work. <a href="#/controls">Controls</a></div>` : '';

  $app.innerHTML = `${head('Overview', `Today so far (${esc(o.day)}, UTC), from work the platform has recorded. 1 reference second = a standard second of GPU work (typical laptop graphics chip) = 1 credit.`, { live: true, at: o.at })}
    ${switches}
    <div class="grid kpis">
      ${kpi('Tasks today', num(t.tasks), '', `${nf(minutes > 0 ? t.tasks / minutes : 0, 1)} per min on average today`)}
      ${kpi('Tasks per minute, now', rate === null ? '—' : nf(rate, 1), '', rate === null ? 'Needs two refreshes (15 s apart)' : 'Change in today\'s total since the last refresh')}
      ${kpiDur('Work today', t.seconds, 'Reference seconds, all modes')}
      ${kpi('Contributors today', num(c.unique), '', `Unique local keys · ${num(c.visits)} visits with work · as of ${time(c.asOf)}`)}
      ${kpi('Clearing price', m?.usdPerReferenceHour == null ? '—' : usd(m.usdPerReferenceHour, 3), m?.usdPerReferenceHour == null ? '' : '/ ref. hour', m ? `${num(m.openBids)} open bids · ${num(m.sellers)} sellers` : 'Market unreachable')}
      ${kpi('Market fee', m ? pct(m.fee, 2) : '—', '', m ? `Last 24 h: ${usd(m.last24h.usd)} traded` : '')}
      ${kpi('Cloudflare bill, this month', !b || !b.configured ? '—' : usd(5 + (b.overageUsd ?? 0), 2), '', !b || !b.configured ? 'Budget guard not configured' :
        `$5 plan + ${usd(b.overageUsd ?? 0, 2)} usage (budget ${usd(ctl.budgetUsd, 0)})${b.held ? ' · <b>work on hold</b>' : ''} · <a href="#/controls">details</a>`)}
    </div>
    <div class="grid two">
      ${panel('Work today by mode', mix.length ? `
        <div class="mixbar" style="margin-bottom:10px">${mix.map(k => `<i style="flex:${t.byMode[k].seconds || t.byMode[k].tasks};background:${MODE_COLOR[k]}" data-tip="${esc(`<b>${MODE_LABEL[k]}</b>${durText(t.byMode[k].seconds)} reference work`)}"></i>`).join('')}</div>
        ${table(['Mode', ['Tasks', 'r'], ['Reference work', 'r'], ['Share', 'r']], MODES.map(k => [
          `<span class="legend" style="margin:0"><span><i style="background:${MODE_COLOR[k]}"></i>${MODE_LABEL[k]}</span></span>`, num(t.byMode[k].tasks), durText(t.byMode[k].seconds), t.seconds ? pct(t.byMode[k].seconds / t.seconds) : '—']))}`
        : empty('No work recorded today yet', ''), { flush: false, hint: 'From daily capacity counters' })}
      ${panel('Alerts', o.alerts.length ? o.alerts.slice(0, 6).map(alertRow).join('') : empty('All clear', 'No alert right now.'), { flush: true, actions: '<a href="#/alerts" class="small">All alerts</a>' })}
    </div>
    <div class="grid two">
      ${panel('Cloudflare usage this month', b?.lines?.length ? usageRows(b.lines, b.checked) : empty('Not read yet', 'The budget guard reads usage from Cloudflare every hour.'),
        { hint: b?.checked ? `Read from Cloudflare ${when(b.checked)}` : '', foot: 'Solid: used so far, as a share of what the paid plan includes. Hatched: at this rate by the end of the month (UTC). Usage past the included amount is billed, up to the budget.' })}
      ${panel('Recent auctions', m && m.recent.length ? table(['Interval', ['Price / ref. h', 'r'], ['Traded', 'r'], ['Demand', 'r'], ['Supply', 'r']],
          m.recent.slice(0, 8).map((r: Any) => [time(r.interval * 10_000), r.usdPerHour === null ? '<span class="faint">no trade</span>' : usd(r.usdPerHour, 3), durText(r.tradedSeconds), durText(r.demandSeconds), durText(r.supplySeconds)]))
        : empty('No auction since the market object started', 'Auctions run only when a selling site\'s visitor asks for work while bids are open.'), { flush: true, hint: 'Held in the market\'s memory' })}
    </div>
    ${panel('Queues of the busiest sites', o.queues ? table(['Site', ['Queued tasks', 'r'], ['On lease', 'r'], ['Open leases', 'r'], 'State'],
        o.queues.sites.map((s: Any) => [siteLink(s.site, s.domain), num(s.queued), num(s.leased), num(Object.values(s.openLeases as Record<string, number>).reduce((a, b) => a + b, 0)), s.stopped ? badge('stopped', 'crit') : badge('running', 'ok')]))
      : empty('Not loaded yet', 'Open Work & quality to read the busiest sites\' queues (at most every 10 minutes: each read costs storage rows).'),
      { flush: true, hint: o.queues ? `As of ${time(o.queues.asOf)} · refreshed from Work & quality` : '' })}`;
}
function alertRow(a: Any) {
  const icon = a.level === 'critical' ? '!' : a.level === 'warning' ? '!' : 'i';
  return `<div class="alert ${a.level}"><span class="icon">${icon}</span><div><div class="title">${esc(a.title)}</div><div class="detail">${esc(a.detail)}</div></div>${a.link ? `<a href="${esc(a.link)}" class="small">Open</a>` : '<span></span>'}</div>`;
}
function usageRows(lines: Any[], at: number) {
  const d = new Date(at), start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  const pace = (end - start) / Math.max(3600_000, at - start);
  return lines.map(l => {
    const percent = l.used / l.included * 100, projected = percent * pace, cls = projected >= 100 ? 'crit' : projected >= 70 ? 'warn' : '';
    return `<div style="margin-bottom:14px"><div class="row" style="justify-content:space-between"><b>${esc(l.label)}</b>
      <span class="num">${num(Math.round(l.used))} <span class="faint">/ ${num(l.included)} · ${nf(percent, 1)}% · ~${nf(projected, 0)}% by month end${l.usd ? ` · ${usd(l.usd)}` : ''}</span></span></div>
      <div class="meter ${cls}"><i class="proj" style="width:${Math.min(100, projected)}%"></i><i style="width:${Math.min(100, percent)}%"></i></div></div>`;
  }).join('');
}

// ---- Growth and directory: who uses PageWatt ----

let period = 30, hideOwn = true;
const periodSelect = () => `<select data-period aria-label="Period">${[7, 30, 90].map(d => `<option value="${d}" ${d === period ? 'selected' : ''}>Last ${d} days</option>`).join('')}</select>`;
function onPeriod() { $app.querySelector<HTMLSelectElement>('[data-period]')!.onchange = e => { period = Number((e.target as HTMLSelectElement).value); void route(); }; }

async function growthPage() {
  const g = await api('GET', `/growth?days=${period}`);
  const change = (now: number, before: number) => `${num(before)} in the ${period} days before${before ? ` (${now >= before ? '+' : '−'}${nf(Math.abs(now - before) / before * 100)}%)` : ''}`;
  const count = (label: string, c: Any) => kpi(label, num(c.total), '', `+${num(c.added)} in ${period} days · +${num(c.addedBefore)} in the ${period} before`);
  const w = g.work, days = g.perDay as Any[];
  const chart = (title: string, key: string, tip: string, hint = '') => panel(title, bars(days.map(d => ({ label: d.day, values: { [key]: d[key] } })), [key], v => nf(v), { [key]: 'var(--s1)' }, { [key]: tip }), { hint });
  const hours = { outsideSeconds: 'var(--s2)', ownSeconds: 'var(--s1)' }, names = { outsideSeconds: 'Outside', ownSeconds: 'Yours' };
  $app.innerHTML = `${head('Growth', 'Accounts, websites and devices of other people. Your own account, its organizations and the demo sites are left out unless a chart says otherwise.', { at: g.at, actions: periodSelect() })}
    <div class="grid kpis">
      ${count('Users', g.users)}${count('Verified websites', g.sites)}${count('Enrolled devices', g.devices)}${count('Organizations', g.orgs)}
      ${kpi('Websites with activity', num(g.activeSites.now), '', change(g.activeSites.now, g.activeSites.before))}
      ${kpiDur('Work done outside', w.outside.seconds, change(Math.round(w.outside.seconds), Math.round(w.outsideBefore.seconds)).replace(/^[\d,.]+/, durText(w.outsideBefore.seconds)))}
      ${kpi('Visitor browsers', num(g.visitors.now), '', change(g.visitors.now, g.visitors.before))}
    </div>
    <div class="grid two">
      ${chart('New users per day', 'users', 'New users')}
      ${chart('New websites per day', 'sites', 'New websites', 'Verified websites')}
      ${chart('New devices per day', 'devices', 'New devices', 'Enrolled browsers, overnight app, desktop workers')}
      ${chart('Visitor browsers per day', 'visitors', 'Browsers', 'All sites, including yours')}
    </div>
    <div style="margin-top:16px">${panel('Work per day', `${bars(days.map(d => ({ label: d.day, values: { outsideSeconds: d.outsideSeconds, ownSeconds: d.ownSeconds } })), ['outsideSeconds', 'ownSeconds'], durText, hours, names)}${legend(['outsideSeconds', 'ownSeconds'], names, hours)}`,
      { hint: 'Reference work done by visitors and devices, by whose site or fleet they worked through' })}</div>
    <p class="small faint">Visitor browsers are anonymous, so they cannot be separated into yours and other people's: visits to the demo sites from your own browsers are counted. One person using two sites or two browsers counts twice. Days are in UTC.</p>`;
  onPeriod();
}

const mine = (r: Any) => (r.own ? ` ${badge('yours')}` : '');
const work = (label: string, get: (r: Any) => Any): Column[] => [
  { label: `${label}: tasks`, value: r => get(r).tasks, html: r => num(get(r).tasks), right: true },
  { label: `${label}: work`, csv: `${label}: reference seconds`, value: r => Math.round(get(r).seconds * 10) / 10, html: r => durText(get(r).seconds), right: true }];
const date = (label: string, key: string, exact = true): Column => ({ label, value: r => (typeof r[key] === 'string' ? Date.parse(r[key]) : r[key]) ?? null, date: true, html: r => {
  const t = typeof r[key] === 'string' ? Date.parse(r[key]) : r[key];
  // Activity is recorded per day; only sign-ins and check-ins have a time.
  const day = !t || !exact || t % 864e5 === 0;
  return t ? `<span title="${esc(when(t))}">${day ? new Date(t).toLocaleDateString('en-GB', { dateStyle: 'medium', timeZone: 'UTC' }) : ago(t)}</span>` : '—'; } });
const text = (label: string, key: string): Column => ({ label, value: r => r[key] ?? '', html: r => esc(r[key] ?? '') || '—' });
const count = (label: string, key: string): Column => ({ label, value: r => r[key] ?? null, html: r => (r[key] === null ? '—' : num(r[key])), right: true });
const state: Column = { label: 'State', value: r => r.state, html: r => badge(r.state, ({ active: 'ok', verified: 'ok', enrolled: 'ok', stopped: 'crit', closing: 'warn' } as Record<string, string>)[r.state] ?? '') };

const LISTS: Record<string, { title: string; intro: string; cols: Column[]; sort: string; note?: string; only?: [string, (r: Any) => boolean] }> = {
  users: { title: 'Users', intro: 'Everyone with an account.', sort: 'Joined', cols: [
    { label: 'User', value: r => r.email, html: r => `<b>${esc(r.email)}</b>${mine(r)}${r.name ? `<span class="sub">${esc(r.name)}</span>` : ''}` },
    date('Joined', 'created', false), date('Last seen', 'seen'),
    { label: 'Organizations', value: r => r.orgs.join('; '), html: r => esc(r.orgs.join(', ')) || '—' },
    count('Websites', 'sites'), count('Devices', 'devices'), ...work('Devices', r => r),
    { label: '2FA', value: r => (r.twoFactor ? 'on' : 'off'), html: r => (r.twoFactor ? 'on' : '<span class="faint">off</span>') }, state],
    note: 'Devices, tasks and work: done by the devices the user enrolled. Last seen comes from sessions that are still open, and is empty after logging out.' },
  orgs: { title: 'Organizations', intro: 'Every organization, including the personal one that comes with each account.', sort: 'Created', cols: [
    { label: 'Organization', value: r => r.name, html: r => `<b>${esc(r.name)}</b>${mine(r)}${r.personal ? '<span class="sub">personal</span>' : ''}` },
    text('Owner', 'owner'), date('Created', 'created', false), date('Last activity', 'last', false), count('Members', 'members'), count('Websites', 'sites'), count('Devices', 'devices'),
    ...work('Given', r => r.given), ...work('Received', r => r.received), state],
    note: 'Given: work done by the visitors of its websites and by its devices. Received: work done for its jobs. Last activity is within the period.' },
  devices: { title: 'Devices', intro: 'Enrolled browsers, overnight apps and desktop workers, then the anonymous browsers of visitors who agreed to help.', sort: 'Last active', cols: [
    { label: 'Device', value: r => r.name, html: r => `<b>${esc(r.name)}</b>${mine(r)}` },
    text('Type', 'type'), text('Owner', 'owner'), text('Organization', 'org'), date('Since', 'created', false), date('Last active', 'last'), ...work('Done', r => r),
    { label: 'Busy time', csv: 'Busy seconds', value: r => Math.round(r.busySeconds), html: r => durText(r.busySeconds), right: true }, count('Worked for (sites)', 'sites'), state],
    note: 'The work of enrolled devices is counted from 21 December 2026. A visitor is a random key in one browser: PageWatt has no name, address or location for it, and does not link it to an account.' },
  sites: { title: 'Websites', intro: 'Every website. Open one to see its jobs and queue, stop it, cancel a job or ban a contributor key.', sort: 'Added', only: ['Active only', r => r.given.tasks + r.received.tasks > 0], cols: [
    { label: 'Website', value: r => r.domain, html: r => `<a href="#/sites/${esc(r.id)}"><b>${esc(r.domain)}</b></a>${mine(r)}${r.domain !== r.id ? `<span class="sub mono">${esc(r.id)}</span>` : ''}` },
    text('Organization', 'org'), text('Owner', 'owner'), date('Added', 'created', false), date('Last activity', 'last', false),
    ...work('By visitors', r => r.given), ...work('For its jobs', r => r.received), text('Idle capacity', 'idle'), state],
    note: 'By visitors: work done by the website\'s readers. For its jobs: work done for the website, by its own readers or others.' }
};
const tables: Record<string, DataTable> = {};

async function listPage(name: string) {
  const l = LISTS[name]!, r = await api('GET', `/lists/${name}?days=${period}`);
  const t = (tables[name] ??= new DataTable(l.cols, l.sort, `pagewatt-${name}`));
  $app.innerHTML = `${head(l.title, `${l.intro} Work is for the last ${period} days.`, { at: r.at, actions: periodSelect() })}
    <section class="panel"><div class="toolbar"><input type="search" data-q placeholder="Search" aria-label="Search" value="${esc(t.query)}" style="width:240px">
      <label class="check"><input type="checkbox" data-own ${hideOwn ? 'checked' : ''}> Hide mine</label>
      ${l.only ? `<label class="check"><input type="checkbox" data-only ${t.only ? 'checked' : ''}> ${l.only[0]}</label>` : ''}
      <span class="faint small" data-count></span><button data-csv style="margin-left:auto">Export CSV</button></div>
      <div data-table></div>${l.note || r.truncated ? `<div class="panel-foot">${r.truncated ? `Only the first ${num(r.rows.length)} rows are loaded. ` : ''}${l.note ?? ''}</div>` : ''}</section>`;
  const draw = () => {
    t.rows = (r.rows as Any[]).filter(x => (!hideOwn || !x.own) && (!t.only || !l.only || l.only[1](x)));
    t.render($app.querySelector<HTMLElement>('[data-table]')!, $app.querySelector<HTMLElement>('[data-count]')!);
  };
  $app.querySelector<HTMLInputElement>('[data-q]')!.oninput = e => { t.query = (e.target as HTMLInputElement).value; t.page = 0; draw(); };
  $app.querySelector<HTMLInputElement>('[data-own]')!.onchange = e => { hideOwn = (e.target as HTMLInputElement).checked; t.page = 0; draw(); };
  const only = $app.querySelector<HTMLInputElement>('[data-only]');
  if (only) only.onchange = () => { t.only = only.checked; t.page = 0; draw(); };
  $app.querySelector<HTMLButtonElement>('[data-csv]')!.onclick = () => t.download();
  onPeriod(); draw();
}

// ---- Network (§9.2) ----

async function networkPage() {
  const n = await api('GET', '/network');
  const s = n.sites, perDay = n.contributors.perDay as Any[];
  const buyers = Object.entries(n.buyers as Record<string, number>);
  $app.innerHTML = `${head('Network', 'Sites, contributors and buyers. Active means the site\'s visitors did work that day (UTC calendar days).', { at: Date.now() })}
    <div class="grid kpis">
      ${kpi('Sites', num(s.total), '', `${num(s.verified)} verified · ${num(s.new7d)} new in 7 days`)}
      ${kpi('Active today', num(s.active.d1), 'sites')}
      ${kpi('Active, 7 days', num(s.active.d7), 'sites')}
      ${kpi('Active, 30 days', num(s.active.d30), 'sites')}
      ${kpi('Contributors today', num(perDay.at(-1)?.unique ?? 0), '', 'Unique local keys')}
      ${kpi('Contributors, 30 days', n.contributors.last30Days === null ? '—' : num(n.contributors.last30Days), '', n.contributors.last30Days === null ? 'After the first daily rollup' : 'Unique keys, as of the last rollup')}
    </div>
    <div class="notice"><span>Opt-in rate, retention, devices and geography are not shown: they would need data the platform does not collect (banner impressions, returning visitors, device or country per request), and PageWatt sends no beacons. A contributor is a random key made in one browser for one site, so one person on two sites counts twice.</span></div>
    <div class="grid two">
      ${panel('Contributors per day', `${bars(perDay.map(d => ({ label: d.day, values: { unique: d.unique } })), ['unique'], v => nf(v), { unique: 'var(--s1)' }, { unique: 'Unique keys' })}`, { hint: 'Daily rollups + today' })}
      ${panel('New sites per day (30 days)', bars(everyDay(n.newPerDay, { n: 0 }).map(d => ({ label: d.day, values: { n: d.n } })), ['n'], v => nf(v), { n: 'var(--s1)' }, { n: 'New sites' }))}
    </div>
    <div class="grid two">
      ${panel('Top sites by work their visitors did (7 days)', table(['Site', ['Tasks', 'r'], ['Reference work', 'r']], (n.topSites as Any[]).map(t => [siteLink(t.site, t.domain), num(t.tasks), durText(t.seconds)]), ['No work in the last 7 days']), { flush: true })}
      ${panel('Buyers', table(['State', ['Buyers', 'r']], buyers.map(([k, v]) => [stateBadge(k), num(v)]), ['No buyers yet']), { flush: true, actions: '<a class="small" href="#/review">Review queue</a>' })}
    </div>`;
}

// ---- Work and quality (§9.3) ----

let workDays = 14;
let workForce = false;
/** Storage of the site queues (platform retention.ts), read when the hourly retention run visits them. */
function storagePanel(s: Any) {
  const size = (b: number) => b >= 1e9 ? `${nf(b / 1e9, 2)} GB` : b >= 1e6 ? `${nf(b / 1e6, 1)} MB` : `${nf(b / 1e3, 0)} kB`;
  return `<div style="margin-top:16px">${panel(`Storage: ${size(s.total)} in ${num(s.queues)} queues`, s.top.length
      ? table(['Queue', ['Size', 'r'], ['Jobs', 'r'], 'Read'], (s.top as Any[]).map(q => [siteLink(q.site, null), size(q.bytes), num(q.jobs), when(q.checked)]))
      : empty('Not read yet', 'The hourly retention run reads each queue\'s size.'),
    { flush: true, foot: 'The largest 20. A queue can hold 10 GB; the plan includes 5 GB in all, then about $0.20 per GB a month. Results of finished jobs are erased 90 days after the job ends, except the search index in use and watched jobs. Alerts above 5 GB for a queue and 4 GB in all.' })}</div>`;
}

/** What verification costs: useful results against copies, tests and refused ones (platform checks.ts). */
function checksPanel(c: Any | null) {
  const rows: Array<[string, string, string]> = [['useful', 'Useful results', 'First accepted result of a task'], ['copies', 'Copies', 'Asked to compare with a first result, mostly because it came from a new browser'],
    ['tests', 'Test tasks', 'Tasks whose answer is already known'], ['refused', 'Refused', 'Malformed or failed']];
  return `<div style="margin-top:16px">${panel('Useful work after verification', c ? table(['Results', 'Meaning', ['Count', 'r'], ['Share of work', 'r']],
      rows.map(([k, name, what]) => [name, `<span class="muted">${what}</span>`, num(c.kinds[k].results), pct(c.kinds[k].share)]))
    : empty('Nothing counted yet', 'Counted from 21 December 2026, on every submission.'),
    { flush: true, foot: c ? `Since ${esc(c.since)}, private fleets left out. ${pct(c.freshShare)} of the results came from browsers not yet trusted (fewer than 20 accepted results on a site). Shares are of reference work; model loading is not included.` : '' })}</div>`;
}

async function workPage() {
  const refresh = workForce; workForce = false;
  const w = await api('GET', `/work?days=${workDays}${refresh ? '&refresh=1' : ''}`);
  const q = w.quality;
  const daysSeg = `<span class="seg">${[7, 14, 30, 90].map(d => `<button data-days="${d}" class="${d === workDays ? 'on' : ''}">${d} d</button>`).join('')}</span>`;
  $app.innerHTML = `${head('Work & quality', 'Tasks and reference work by mode and site, and the health of the busiest site queues (verification, trust, bans).', { at: Date.now(), actions: daysSeg })}
    ${panel(`Reference work per day, by mode (${workDays} days)`, `${legend(MODES)}${bars(everyDay(w.byDay, { byMode: {} }).map(d => ({ label: d.day, values: Object.fromEntries(MODES.map(k => [k, d.byMode[k]?.seconds ?? 0])) })), MODES, durText)}
      <details class="raw" style="margin-top:8px"><summary>Table view</summary>${table(['Day', ...MODES.map(k => [MODE_LABEL[k]!, 'r'] as [string, string])], (w.byDay as Any[]).map(d => [d.day, ...MODES.map(k => `${num(d.byMode[k].tasks)} <span class="faint">· ${durText(d.byMode[k].seconds)}</span>`)]))}</details>`,
      { foot: `Average contributor busy time per accepted task: ${w.busySecondsPerTask === null ? '— (after the first daily rollup)' : `${nf(w.busySecondsPerTask, 2)} s`}. Each task counts once: own, exchange and market work on the site whose job ran; the platform share on the site whose visitors gave it.` })}
    ${checksPanel(w.checks)}
    ${storagePanel(w.storage)}
    <div class="panel" style="margin-top:16px"><div class="panel-head"><h2>Sites by reference work (${workDays} days)</h2></div><div class="panel-body flush">
      ${table(['Site', ['Tasks', 'r'], ['Reference work', 'r'], 'Mix'], (w.bySite as Any[]).map(s => [siteLink(s.site, s.domain), num(s.tasks), durText(s.seconds),
        `<div class="mixbar" style="width:160px">${MODES.filter(k => s.byMode[k].seconds > 0).map(k => `<i style="flex:${s.byMode[k].seconds};background:${MODE_COLOR[k]}" data-tip="${esc(`<b>${MODE_LABEL[k]}</b>${num(s.byMode[k].tasks)} tasks · ${durText(s.byMode[k].seconds)}`)}"></i>`).join('')}</div>`]), ['No work in this period'])}
    </div></div>
    <section class="panel" style="margin-top:16px"><div class="panel-head"><h2>Queue health, busiest sites</h2>
      <span class="row"><span class="hint">As of ${time(q.asOf)} · read at most every 10 minutes (each read costs the site's task rows)</span><button class="small" data-q-refresh>Read now</button></span></div>
      <div class="panel-body flush">${table(['Site', ['Queued', 'r'], ['On lease', 'r'], ['Done', 'r'], ['Verified', 'r'], ['Failed', 'r'], ['Disputes', 'r'], ['Known answers', 'r'], ['Keys', 'r'], ['Trusted', 'r'], ['Flagged', 'r'], ['Banned', 'r']],
        (q.sites as Any[]).map(s => [siteLink(s.site, s.domain) + (s.stopped ? ' ' + badge('stopped', 'crit') : ''), num(s.tasks.queued), num(s.tasks.leased), num(s.tasks.done), num(s.tasks.verified), num(s.tasks.failed), num(s.tasks.disputes), num(s.knownAnswers), num(s.contributors.total), num(s.contributors.trusted), s.contributors.flagged ? badge(num(s.contributors.flagged), 'warn') : '0', s.contributors.banned ? badge(num(s.contributors.banned), 'crit') : '0']),
        ['No site queue read yet'])}</div>
      <div class="panel-foot">Verified: done tasks two contributors agreed on. Disputes: tasks restarted after three disagreeing results. Flagged: keys with strikes (a disagreeing result, or a failed known answer counts double); banned at 2 strikes. Known-answer failures are not counted apart from strikes.</div></section>`;
  $app.querySelectorAll<HTMLButtonElement>('[data-days]').forEach(b => (b.onclick = () => { workDays = Number(b.dataset.days); void route(); }));
  $app.querySelector<HTMLButtonElement>('[data-q-refresh]')!.onclick = () => { workForce = true; void route(); };
}

// ---- Market (§9.1, §9.4) ----

async function marketPage() {
  const [m, h] = await Promise.all([api('GET', '/market'), api('GET', '/house').catch(() => null)]);
  const open = (m.bids as Any[]).filter(b => b.state === 'open');
  const closed = (m.bids as Any[]).filter(b => b.state !== 'open');
  const bidRows = (list: Any[]) => list.map(b => [
    `<span class="mono">${esc(short(b.id))}</span><span class="sub">${esc(b.task ?? '')} · ${esc(b.model ?? '')}</span>`,
    b.buyer ? `${esc(b.buyer.name)}<span class="sub">${esc(b.buyer.email)}</span>` : `<span class="mono">${esc(b.owner)}</span>`,
    stateBadge(b.state), usd(b.usdPerHour, 3), usd(b.spentUsd), usd(b.budgetUsd),
    `<div class="bar"><i style="width:${Math.min(100, b.budgetUsd ? 100 * b.spentUsd / b.budgetUsd : 0)}%"></i></div>`, ago(b.created)]);
  const feeAction = `${m.maxFee ? '<button data-fee>Change fee</button>' : ''}<button data-mpause class="${m.paused ? 'primary' : 'ghost-danger'}">${m.paused ? 'Resume market' : 'Pause market'}</button>`;
  $app.innerHTML = `${head('Market', 'One batch auction (at most every 10 s, only on demand) trading seconds of reference work. Prices per reference hour.', { live: true, at: Date.now(), actions: feeAction })}
    ${m.paused ? '<div class="notice warn"><b>The market is paused.</b>&nbsp;No auctions and no claims: selling sites\' visitors fall back to the exchange.</div>' : ''}
    <div class="grid kpis">
      ${kpi('Clearing price', m.usdPerReferenceHour === null ? '—' : usd(m.usdPerReferenceHour, 3), m.usdPerReferenceHour === null ? '' : '/ ref. hour', 'Last auction that traded')}
      ${kpi('Fee', pct(m.fee, 2), '', m.maxFee ? `Of each sale · up to ${pct(m.maxFee, 0)}` : 'Buyers pay sites directly')}
      ${kpi('Open bids', num(open.length), '', `${usd(open.reduce((s, b) => s + b.budgetUsd - b.spentUsd, 0))} budget left`)}
      ${kpi('Selling sites', num(m.sellers.length))}
      ${kpi('Traded, all time', usd(m.money.gmvUsd), '', `${nf(m.money.referenceHours, 2)} reference hours`)}
      ${kpi('Last sale', m.lastSaleHour ? ago(m.lastSaleHour) : '—', '', 'Hour of the latest sale')}
    </div>
    ${panel('Sales per hour (48 h)', `${bars(everyHour(m.hours).map(h => ({ label: new Date(h.hour).toISOString().slice(0, 13).replace('T', ' ') + 'h', values: { usd: h.usd } })), ['usd'], v => usd(v, 4), { usd: 'var(--s1)' }, { usd: 'Work sold' })}`, { hint: 'UTC' })}
    <div class="grid two">
      ${panel('Order book: bids', table([['Market', ''], ['Price / ref. h', 'r'], ['Orders', 'r']], (m.book.bids as Any[]).map(b => [`<span class="mono">${esc(short(b.market, 28))}</span>`, usd(b.usdPerHour, 3), num(b.orders)]), ['No open bids']), { flush: true })}
      ${panel('Order book: asks (selling sites)', table([['Reserve / ref. h', ''], ['Sellers', 'r'], ['Supply forecast', 'r']], (m.book.asks as Any[]).map(a => [usd(a.usdPerHour, 3), num(a.sellers), durText(a.forecastSeconds)]), ['No site is selling']), { flush: true })}
    </div>
    ${h ? housePanel(h) : ''}
    ${panel('Open bids', table(['Bid', 'Buyer', 'State', ['Price / ref. h', 'r'], ['Spent', 'r'], ['Budget', 'r'], 'Used', 'Placed'], bidRows(open), ['No open bids', 'Approved orders place their bid here.']), { flush: true, hint: 'Kill a bid from the review queue (orders) or block the buyer' })}
    <div class="grid two">
      ${panel('Selling sites', table(['Site', ['Asks now / ref. h', 'r'], 'Price'], (m.sellers as Any[]).map(s => [siteLink(s.site, s.domain), usd(s.askUsdPerHour ?? s.usdPerHour, 3), s.auto ? `Automatic<span class="sub">${usd(s.usdPerHour, 3)} to ${s.maxUsdPerHour == null ? 'no maximum' : usd(s.maxUsdPerHour, 3)}</span>` : 'Fixed']), ['No site is selling']), { flush: true })}
      ${panel('Recent auctions', table(['Time', ['Price', 'r'], ['Traded', 'r'], ['Demand', 'r'], ['Supply', 'r']], (m.recent as Any[]).slice(0, 10).map(r => [time(r.at), r.usdPerHour === null ? '<span class="faint">no trade</span>' : usd(r.usdPerHour, 3), durText(r.tradedSeconds), durText(r.demandSeconds), durText(r.supplySeconds)]), ['No auction since the market object started']), { flush: true, hint: 'In memory only' })}
    </div>
    ${panel('Closed bids (latest 50)', table(['Bid', 'Buyer', 'State', ['Price / ref. h', 'r'], ['Spent', 'r'], ['Budget', 'r'], 'Used', 'Placed'], bidRows(closed), ['No closed bids']), { flush: true })}`;
  $app.querySelector<HTMLButtonElement>('[data-fee]')?.addEventListener('click', () => void feeDialog(m.fee, m.maxFee));
  $app.querySelector<HTMLButtonElement>('[data-mpause]')!.onclick = () => marketPause(!m.paused);
  wireHouse();
}

// House orders (house.ts): the platform owner's standing bid and ask, so the public book is never empty.
function housePanel(h: Any) {
  const bids = (h.bids as Any[]).map(b => [
    `<span class="mono">${esc(short(b.id))}</span><span class="sub">${esc(b.task ?? '')} · ${esc(b.model ?? '')}</span>${b.warning ? `<span class="sub" style="color:var(--warn)">${esc(b.warning)}</span>` : ''}`,
    `${siteLink(b.site)}<span class="sub mono">round ${esc(short(b.job))}${b.round ? ` · ${esc(b.round.state)} ${num(b.round.done)}/${num(b.round.tasks)}` : ''}</span>`,
    `${esc(b.payer.name ?? '')}<span class="sub mono">${esc(b.payer.org)}</span>`,
    usd(b.usdPerHour, 3), `${usd(b.today.spentUsd)} / ${usd(b.dailyUsd)}`,
    `<button class="ghost-danger" data-house-cancel="${esc(b.id)}">Cancel</button>`]);
  const asks = (h.asks as Any[]).map(a => [siteLink(a.site), usd(a.askUsdPerHour ?? a.usdPerHour, 3), a.auto ? `Automatic<span class="sub">${usd(a.usdPerHour, 3)} to ${a.maxUsdPerHour == null ? 'no maximum' : usd(a.maxUsdPerHour, 3)}</span>` : 'Fixed', `<button class="ghost-danger" data-house-unask="${esc(a.site)}">Stop selling</button>`]);
  return `<div class="grid two">
    ${panel('House bids', table(['Bid', 'Site and round', 'Payer', ['Price / ref. h', 'r'], ['Today', 'r'], ''], bids, ['No house bid', 'Place one so the public book always shows a buyer.']),
      { flush: true, actions: '<button data-house-bid class="primary">Place house bid</button>', foot: 'Standing bids of PageWatt. They run only on sites of the same organization or of the platform, so no money is owed. Work on other sites uses exchange credits. The budget renews each UTC day.' })}
    ${panel('House asks (selling sites)', table(['Site', ['Asks now / ref. h', 'r'], 'Price', ''], asks, ['No site is selling']),
      { flush: true, actions: '<button data-house-ask>Set reserve</button>', foot: esc(h.howToTrade) })}
  </div>`;
}
function wireHouse() {
  const field = (id: string, label: string, value = '', type = 'text') => `<div class="field"><label for="${id}">${label}</label><input id="${id}" type="${type}" value="${esc(value)}" ${type === 'number' ? 'step="any" min="0"' : ''}></div>`;
  $app.querySelector<HTMLButtonElement>('[data-house-bid]')?.addEventListener('click', async () => {
    const c = await confirmAction({ title: 'Place a house bid', confirm: 'Place bid', note: true,
      body: `<p class="muted">A standing bid on an open job of one site. It is matched only with sites of the same organization or of the platform, and no money is paid. Leave the job empty to use the site's latest search index; a finished job starts a new round.</p>
        ${field('site', 'Site whose job is paid for', 'tales-pagewatt-com')}${field('job', 'Job id (optional)')}${field('org', 'Paying organization id (optional: the site\'s own)')}
        ${field('usdPerHour', 'Price, USD per reference hour', '0.10', 'number')}${field('dailyUsd', 'Daily budget, USD', '1', 'number')}` });
    if (!c) return;
    const f = c.fields as Record<string, string>;
    try {
      await api('POST', '/house/bids', { site: f.site, job: f.job || undefined, org: f.org || undefined, usdPerHour: Number(f.usdPerHour), dailyUsd: Number(f.dailyUsd), note: c.note });
      toast('House bid placed.'); void route();
    } catch (e) { toast((e as Error).message, true); }
  });
  $app.querySelector<HTMLButtonElement>('[data-house-ask]')?.addEventListener('click', async () => {
    const c = await confirmAction({ title: 'Set a selling site\'s reserve', confirm: 'Save reserve', note: true,
      body: `<p class="muted">The site sells its idle readers' capacity at this reserve or above. It must not be the house bid's site.</p>
        ${field('site', 'Selling site', 'demo-pagewatt-com')}${field('usdPerHour', 'Reserve (the minimum with an automatic price), USD per reference hour', '0.05', 'number')}
        ${field('maxUsdPerHour', 'Maximum with an automatic price (optional), USD per reference hour', '', 'number')}
        <div class="field"><label><input id="auto" type="checkbox" checked> Automatic price: moves after each auction between the reserve and the maximum, never above the best open bid</label></div>` });
    if (!c) return;
    const f = c.fields as Record<string, string>;
    try { await api('PUT', `/house/asks/${encodeURIComponent(f.site!)}`, { usdPerHour: Number(f.usdPerHour), auto: (c.fields as Record<string, unknown>).auto === true, maxUsdPerHour: f.maxUsdPerHour ? Number(f.maxUsdPerHour) : null, note: c.note }); toast('Reserve saved.'); void route(); }
    catch (e) { toast((e as Error).message, true); }
  });
  $app.querySelectorAll<HTMLButtonElement>('[data-house-cancel]').forEach(b => { b.onclick = () => act(
    { title: 'Cancel this house bid?', body: 'It leaves the book now. Work already out still settles.', confirm: 'Cancel bid', danger: true, note: true },
    note => api('DELETE', `/house/bids/${b.dataset.houseCancel}`, { note }), 'House bid cancelled.'); });
  $app.querySelectorAll<HTMLButtonElement>('[data-house-unask]').forEach(b => { b.onclick = () => act(
    { title: `Stop selling ${b.dataset.houseUnask}?`, body: 'Its readers no longer run buyers\' work.', confirm: 'Stop selling', danger: true, note: true },
    note => api('PUT', `/house/asks/${b.dataset.houseUnask}`, { usdPerHour: null, note }), 'Stopped selling.'); });
}
async function feeDialog(fee: number, maxFee: number) {
  clearTimeout(timer);
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<form class="modal"><h3>Market fee</h3><div class="body">
    <p class="muted" style="margin-top:4px">The platform's share of each sale, from 0 to ${pct(maxFee, 0)}. Applies to work settled from now on; receipts already written keep their fee.</p>
    <div class="field"><label for="fee">Fee (%)</label><input id="fee" type="number" min="0" max="${maxFee * 100}" step="0.01" value="${+(fee * 100).toFixed(4)}" required style="width:140px"></div>
    <div class="field"><label for="note">Note for the audit log (optional)</label><textarea id="note" maxlength="500"></textarea></div></div>
    <div class="foot"><button type="button" data-x="cancel">Cancel</button><button class="primary">Save fee</button></div></form>`;
  document.body.appendChild(bg);
  const form = bg.querySelector('form')!;
  const close = () => { bg.remove(); if (LIVE.has(page)) void route(); };
  bg.querySelector<HTMLButtonElement>('[data-x=cancel]')!.onclick = close;
  form.onsubmit = async e => {
    e.preventDefault();
    const v = Number((form.querySelector('#fee') as HTMLInputElement).value);
    if (!(v >= 0 && v <= maxFee * 100)) return toast(`Give a fee from 0 to ${maxFee * 100}%.`, true);
    try {
      await api('PUT', '/controls/fee', { fee: Math.round(v * 100) / 10_000, note: (form.querySelector('#note') as HTMLTextAreaElement).value });
      toast(`Fee set to ${nf(v, 2)}%.`); close();
    } catch (err) { toast((err as Error).message, true); }
  };
  (form.querySelector('#fee') as HTMLInputElement).focus();
}
const marketPause = (paused: boolean) => act(
  { title: paused ? 'Pause the market?' : 'Resume the market?', body: paused ? 'No auction runs and no visitor claims buyers\' work until you resume. Open bids stay open; leases already out still settle.' : 'Auctions run again on demand.', confirm: paused ? 'Pause market' : 'Resume market', danger: paused, note: true },
  note => api('POST', '/controls/market', { paused, note }), paused ? 'Market paused.' : 'Market resumed.');

// ---- Money (§9.4) ----

let reconcile: Any = null;
async function moneyPage() {
  const [m, st] = await Promise.all([api('GET', '/market'), api('GET', '/money').catch(e => (e instanceof ApiError && (e.status === 404 || e.status === 501) ? null : Promise.reject(e)))]);
  const mo = m.money;
  const cents = (c: number) => usd(c / 100, 2);
  const stateK: Record<string, string> = { succeeded: 'ok', pending: 'info', failed: 'crit', open: 'warn', refunded: 'info', rejected: '' };
  const rec = reconcile ? `<div class="notice ${reconcile.ok ? '' : 'crit'}"><div><b>${reconcile.ok ? 'Reconciled to the cent.' : 'Reconciliation found problems.'}</b>
      ${reconcile.pagewatt ? table(['', ['Charged', 'r'], ['Refunded', 'r'], ['Paid out', 'r']], [['PageWatt', cents(reconcile.pagewatt.chargedCents), cents(reconcile.pagewatt.refundedCents), cents(reconcile.pagewatt.transferredCents)], ['Stripe', cents(reconcile.stripe.chargedCents), cents(reconcile.stripe.refundedCents), cents(reconcile.stripe.transferredCents)]]) : ''}
      ${(reconcile.problems ?? []).length ? `<ul style="margin:6px 0 0;padding-left:18px">${(reconcile.problems as string[]).map(p => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}</div></div>` : '';
  const directPart = st?.mode !== 'direct' ? '' : `
    <div class="grid kpis">
      ${kpi('Work sold', usd(st.totals.usedUsd), '', `${num(st.totals.tabs)} tabs, from receipts`)}
      ${kpi('Paid to sites', usd(st.totals.paidUsd, 2), '', 'Confirmed by the sites')}
      ${kpi('Still owed', usd(st.totals.owedUsd), '', `Due from ${usd(st.statementUsd, 2)}, within ${st.dueDays} days`)}
      ${kpi('Waiting for a site', usd(st.totals.waitingUsd, 2), '', 'Payments buyers marked as sent')}
      ${kpi('Not received', usd(st.totals.rejectedUsd, 2), '', `Written off: ${usd(st.totals.waivedUsd, 2)}`)}
      ${kpi('Overdue', num(st.totals.overdue), '', 'These buyers\' bids are stopped', st.totals.overdue ? 'crit' : '')}
    </div>
    <div class="grid two">
      ${panel('Tabs', table(['Buyer', 'Seller', ['Work', 'r'], ['Paid', 'r'], ['Owed', 'r'], 'State'], (st.tabs as Any[]).map(t => [esc(t.buyer), esc(t.site), usd(t.usedUsd), usd(t.paidUsd, 2), `<b>${usd(t.owedUsd)}</b>`,
        `<span class="badge dot ${t.overdue ? 'crit' : t.rejected ? 'warn' : t.sent ? 'info' : ''}">${t.overdue ? 'overdue' : t.sent ? 'payment sent' : t.rejected ? 'not received' : t.due ? 'to pay' : 'running'}</span>${t.payable ? '' : '<span class="sub">no payment details</span>'}`]), ['No tab yet']), { flush: true, hint: 'Largest amounts first' })}
      ${panel('Recent payments', table(['Buyer', 'Seller', ['Amount', 'r'], 'State', 'When'], (st.payments as Any[]).map(p => [esc(p.buyer), esc(p.site), usd(p.usd, 2),
        `<span class="badge dot ${p.state === 'confirmed' ? 'ok' : p.state === 'rejected' ? 'warn' : 'info'}">${p.kind === 'waived' ? 'written off' : p.state === 'confirmed' ? 'received' : p.state === 'rejected' ? 'not received' : 'sent'}</span>`, when(p.created)]), ['No payment yet']), { flush: true, hint: 'Latest 50' })}
    </div>`;
  const stripePart = directPart ? directPart : !st ? `<div class="placeholder"><b>Stripe is not connected on this platform.</b><br><code>GET /v1/admin/money</code> is not available.</div>` : `
    ${!st.enabled ? '<div class="notice warn"><b>Stripe keys are not set on the platform:</b>&nbsp;charges and payouts are off.</div>' : ''}
    ${rec}
    <div class="grid kpis">
      ${kpi('Charged', usd(st.charges.usd, 2), '', `${num(st.charges.count)} charges${st.charges.failed ? ` · <b style="color:var(--crit)">${num(st.charges.failed)} failed</b>` : ''}`)}
      ${kpi('Refunded', usd(st.charges.refundedUsd, 2), '', 'After disputes')}
      ${kpi('Paid out', usd(st.transfers.usd, 2), '', `${num(st.transfers.count)} transfers to sites`)}
      ${kpi('Usage billed', usd(st.usage.gmvUsd), '', `${nf(st.usage.referenceHours, 2)} ref. hours · fees ${usd(st.usage.feesUsd)}`)}
      ${kpi('Platform sites, net', usd(st.usage.platformSitesNetUsd, 2), '', 'Sales of sites with no payout account')}
      ${kpi('Open disputes', num(st.disputes.length), '', `Payers have ${st.disputeDays} days to dispute`, st.disputes.length ? 'crit' : '')}
    </div>
    ${panel('Open disputes', table(['Dispute', 'Reason', ['Charge', 'r'], ['Refunded', 'r'], 'Opened', ''], (st.disputes as Any[]).map(d => [
      `<span class="mono">${esc(short(d.id))}</span><span class="sub mono">charge ${esc(short(d.charge))}</span>`, `<span class="wrap">${esc(d.reason)}</span>`, cents(d.charged), cents(d.refunded), when(d.created),
      `<span class="row" style="justify-content:flex-end"><button class="small" data-dispute="${esc(d.id)}" data-left="${d.charged - d.refunded}">Refund</button><button class="small ghost-danger" data-reject="${esc(d.id)}">Reject</button></span>`]), ['No open dispute']), { flush: true })}
    <div class="grid two">
      ${panel('Recent charges', table(['Charge', 'State', ['Amount', 'r'], ['Refunded', 'r'], 'When'], (st.recentCharges as Any[]).map(c => [
        `<span class="mono">${esc(short(c.id))}</span>${c.error ? `<span class="sub">${esc(c.error)}</span>` : ''}`, `<span class="badge dot ${stateK[c.state] ?? ''}">${esc(c.state)}</span>`, cents(c.cents), c.refunded ? cents(c.refunded) : '—', when(c.created)]), ['No charge yet']), { flush: true, hint: 'Latest 50' })}
      ${panel('Recent payouts', table(['Transfer', 'State', ['Amount', 'r'], 'When'], (st.recentTransfers as Any[]).map(t => [
        `<span class="mono">${esc(short(t.id))}</span>${t.error ? `<span class="sub">${esc(t.error)}</span>` : ''}`, `<span class="badge dot ${stateK[t.state] ?? ''}">${esc(t.state)}</span>`, cents(t.cents), when(t.created)]), ['No payout yet']), { flush: true, hint: 'Latest 50 · Mondays (UTC) by the hourly cron' })}
    </div>`;
  const actions = directPart ? '<button data-run class="primary">Run the hourly job now</button>' : st?.enabled ? '<button data-reconcile>Reconcile with Stripe</button><button data-run class="primary">Run billing now</button>' : '';
  $app.innerHTML = `${head('Money', directPart ? 'Buyers pay sites directly. PageWatt keeps the tabs from signed receipts and never receives or sends money.' : `Stripe ${st?.testMode === false ? '<b>live mode</b>' : 'test mode'}: hourly charges, weekly payouts, disputes; and what the market recorded. Invoices and receipts for payers live on Stripe's side. Charges below ${st ? usd(st.minChargeUsd, 2) : 'the minimum'} wait for the next run.`, { at: Date.now(), actions })}
    ${stripePart}
    <h2 style="font-size:15px;margin:24px 0 12px">Market records</h2>
    <div class="grid kpis">
      ${kpi('Gross market volume', usd(mo.gmvUsd), '', directPart ? 'Work sold, all time, test sales included' : 'What buyers paid, all time')}
      ${kpi('Platform fees', usd(mo.feesUsd), '', directPart ? 'From test sales before direct payments' : 'At the fee in force for each sale')}
      ${kpi(directPart ? 'Earned by sellers' : 'Due to sellers', usd(mo.sellersNetUsd), '', 'Gross − fees')}
      ${kpi('Receipts', num(mo.receipts.total), '', `${num(mo.receipts.signed)} signed · ${num(mo.receipts.unsigned)} waiting`)}
    </div>
    <div class="grid two">
      ${panel('Selling sites (all time)', table(['Site', ['Work', 'r'], ['Gross', 'r'], ['Fee', 'r'], ['Net', 'r']], (mo.sellers as Any[]).map(s => [siteLink(s.site, s.domain), durText(s.referenceSeconds), usd(s.grossUsd), usd(s.feeUsd), `<b>${usd(s.netUsd)}</b>`]), ['No sale yet']), { flush: true, hint: 'From market sales' })}
      ${panel('Buyers (all time)', table(['Buyer', ['Bids', 'r'], ['Open', 'r'], ['Spent', 'r'], ['Open budget', 'r']], (mo.buyers as Any[]).map(b => [b.buyer ? `${esc(b.buyer.name)}<span class="sub">${esc(b.buyer.email)}</span>` : `<span class="mono">${esc(b.owner)}</span>`, num(b.bids), num(b.open), usd(b.spentUsd), usd(b.openBudgetUsd)]), ['No buyer yet']), { flush: true, hint: 'From market bids' })}
    </div>`;
  reconcile = null;
  $app.querySelector<HTMLButtonElement>('[data-reconcile]')?.addEventListener('click', async e => {
    const b = e.currentTarget as HTMLButtonElement; b.disabled = true; b.textContent = 'Checking every charge…';
    try { reconcile = await api('GET', '/money/reconcile'); void route(); } catch (err) { toast((err as Error).message, true); b.disabled = false; b.textContent = 'Reconcile with Stripe'; }
  });
  $app.querySelector<HTMLButtonElement>('[data-run]')?.addEventListener('click', async () => {
    if (directPart) {
      if (!(await confirmAction({ title: 'Run the hourly job now?', body: 'Imports new receipts, issues statements by email and stops the bids of buyers whose payment is overdue. This also runs every hour.', confirm: 'Run' }))) return;
      try { const r = await api('POST', '/money/run', {}); toast(`Done: ${num(r.imported ?? 0)} receipts imported, ${num(r.statements ?? 0)} statements issued, ${num(r.bidsStopped ?? 0)} bids stopped.`); void route(); } catch (err) { toast((err as Error).message, true); }
      return;
    }
    const c = await confirmAction({ title: 'Run billing now?', body: `Imports new receipts and charges payers' saved cards in Stripe test mode (the hourly cron does the same).
      <label class="row" style="margin-top:12px"><input type="checkbox" id="payouts"> Also pay out to sites now (normally Mondays)</label>`, confirm: 'Run billing' });
    if (!c) return;
    const payouts = c.fields.payouts === true;
    try {
      const r = await api('POST', '/money/run', { payouts });
      toast(`Billing done: ${num(r.imported ?? 0)} receipts imported, ${num(r.charged ?? 0)} charges (${cents(r.chargedCents ?? 0)}), ${num(r.failed ?? 0)} failed${payouts ? `, ${num(r.transfers ?? 0)} payouts (${cents(r.transferredCents ?? 0)})` : ''}.`);
      void route();
    } catch (err) { toast((err as Error).message, true); }
  });
  $app.querySelectorAll<HTMLButtonElement>('[data-dispute]').forEach(b => (b.onclick = async () => {
    const left = Number(b.dataset.left);
    const c = await confirmAction({ title: 'Refund this dispute?', body: `Refunds through Stripe. Up to ${cents(left)} is left on the charge.
      <div class="field" style="margin-top:12px"><label for="refund">Refund (USD)</label><input id="refund" type="number" min="0.01" step="0.01" max="${left / 100}" value="${(left / 100).toFixed(2)}" style="width:140px"></div>`, confirm: 'Refund', note: 'required' });
    if (!c) return;
    const amount = Math.round(Number(c.fields.refund) * 100);
    if (!(amount > 0 && amount <= left)) return toast(`Give an amount from $0.01 to ${cents(left)}.`, true);
    try { await api('POST', `/disputes/${encodeURIComponent(b.dataset.dispute!)}`, { refundCents: amount, note: c.note }); toast('Refunded.'); void route(); }
    catch (err) { toast((err as Error).message, true); }
  }));
  $app.querySelectorAll<HTMLButtonElement>('[data-reject]').forEach(b => (b.onclick = () => act(
    { title: 'Reject this dispute?', body: 'No refund. The note is kept with the dispute.', confirm: 'Reject dispute', danger: true, note: 'required' },
    note => api('POST', `/disputes/${encodeURIComponent(b.dataset.reject!)}`, { refundCents: null, note }), 'Dispute rejected.')));
}

// ---- Review queue (§8.1, §9.5) ----

async function reviewPage() {
  const [r, b] = await Promise.all([api('GET', '/review'), api('GET', '/buyers')]);
  const orders = r.orders as Any[];
  counts.review = orders.length;
  $app.innerHTML = `${head('Review queue', 'Orders from new buyers, or with something flagged by the automated checks, wait here with their job created and paused, and no bid.', { at: Date.now() })}
    ${orders.length ? orders.map(orderCard).join('') : panel('Orders waiting', empty('Nothing to review', 'New orders that need a person appear here.'))}
    <div style="margin-top:16px">${panel('Buyers', table(['Buyer', 'State', 'Since', ''], (b.buyers as Any[]).map(x => [
      `${esc(x.name)}<span class="sub">${esc(x.email)}</span>`, stateBadge(x.state), when(x.created),
      `<span class="row" style="justify-content:flex-end">${x.state !== 'trusted' ? `<button class="small" data-buyer="${esc(x.owner)}" data-state="trusted">Trust</button>` : ''}${x.state !== 'new' ? `<button class="small" data-buyer="${esc(x.owner)}" data-state="new">Set to new</button>` : ''}${x.state !== 'blocked' ? `<button class="small ghost-danger" data-buyer="${esc(x.owner)}" data-state="blocked">Block</button>` : ''}</span>`]), ['No buyers yet']),
      { flush: true, hint: 'Trusted: orders go live after the automated checks. Blocked: kills every open order.' })}</div>`;
  $app.querySelectorAll<HTMLButtonElement>('[data-order]').forEach(btn => (btn.onclick = () => orderAction(btn.dataset.order!, btn.dataset.action!, btn.dataset.name!)));
  $app.querySelectorAll<HTMLButtonElement>('[data-buyer]').forEach(btn => (btn.onclick = () => {
    const state = btn.dataset.state!;
    void act({ title: state === 'blocked' ? 'Block this buyer?' : state === 'trusted' ? 'Trust this buyer?' : 'Set this buyer back to new?',
      body: state === 'blocked' ? 'Every open order of this buyer is killed now (bid removed, job cancelled), and new orders are refused.' : state === 'trusted' ? 'Their orders will go live after the automated checks, without review (up to $10,000 per order).' : 'Their orders will wait for review again.',
      confirm: state === 'blocked' ? 'Block buyer' : 'Confirm', danger: state === 'blocked', note: true },
    note => api('PUT', `/controls/buyers/${encodeURIComponent(btn.dataset.buyer!)}`, { state, note }), 'Buyer updated.');
  }));
}
function orderCard(o: Any) {
  const c = o.checks ?? {};
  const sample = Array.isArray(o.sample) ? o.sample : [];
  return `<section class="panel"><div class="panel-head"><h2>${esc(o.name)} ${stateBadge(o.state)}</h2><span class="hint">${esc(o.buyer.name)} · ${esc(o.buyer.email)} · ${stateBadge(o.buyer.state)} · ${ago(o.created)}</span></div>
    <div class="panel-body"><div class="grid two">
      <dl class="facts"><dt>Order</dt><dd class="mono">${esc(o.id)}</dd><dt>Market</dt><dd class="mono">${esc(short(o.market, 40))}</dd>
        <dt>Price</dt><dd>${usd(o.usdPerHour, 3)} per reference hour</dd><dt>Budget</dt><dd>${usd(o.budgetUsd)}</dd><dt>Inputs</dt><dd>${num(o.inputs)}</dd>
        <dt>Deadline</dt><dd>${when(o.deadline)}</dd></dl>
      <div>${(o.flags ?? []).length ? `<div class="notice warn" style="margin:0 0 10px"><div><b>Flagged</b><ul style="margin:4px 0 0;padding-left:18px">${(o.flags as string[]).map(f => `<li>${esc(f)}</li>`).join('')}</ul></div></div>` : '<div class="notice" style="margin:0 0 10px">No flag: waiting because the buyer is new.</div>'}
        ${(c.pages ?? []).length ? table(['Sampled page', ['HTTP', 'r'], 'Text found'], (c.pages as Any[]).map(p => [`<a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">${esc(short(p.url, 48))}</a>`, String(p.status ?? '—'), p.textFound === null ? '—' : p.textFound ? badge('yes', 'ok') : badge('no', 'warn')])) : ''}</div>
    </div>
    ${sample.length ? `<details class="raw" style="margin-top:10px"><summary>Sample of inputs (${sample.length})</summary><pre>${esc(JSON.stringify(sample, null, 2))}</pre></details>` : ''}
    </div><div class="panel-foot row" style="justify-content:flex-end">
      <button class="primary small" data-order="${esc(o.id)}" data-action="approve" data-name="${esc(o.name)}">Approve</button>
      <button class="small" data-order="${esc(o.id)}" data-action="reject" data-name="${esc(o.name)}">Reject</button>
      <button class="small ghost-danger" data-order="${esc(o.id)}" data-action="kill" data-name="${esc(o.name)}">Kill</button></div></section>`;
}
const orderAction = (id: string, action: string, name: string) => act({
  title: `${action[0]!.toUpperCase()}${action.slice(1)} “${name}”?`,
  body: action === 'approve' ? 'The job is started and its bid goes on the order book.' : action === 'reject' ? 'The order is refused and its job cancelled. The note is shown to the buyer.' : 'The bid is removed and the job cancelled.',
  confirm: action === 'approve' ? 'Approve' : action === 'reject' ? 'Reject order' : 'Kill order', danger: action !== 'approve', note: action === 'reject' ? 'required' : true
}, note => api('POST', `/controls/orders/${encodeURIComponent(id)}/${action}`, { note }), action === 'approve' ? 'Order approved: bid placed.' : `Order ${action === 'reject' ? 'rejected' : 'killed'}.`);

// ---- Sites (§9.2, §9.5) ----

// PageWatt's own demonstration sites. The platform runs them (their work is placed by apps/demos/scripts/jobs.ts), so
// they belong to no organization and appear in no dashboard: this page is where they are looked after.
const DEMOS: Array<[string, string, string]> = [
  ['demo-pagewatt-com', 'demo.pagewatt.com', 'Public-domain articles, search index built by readers'],
  ['tales-pagewatt-com', 'tales.pagewatt.com', "Grimms' Fairy Tales, the test site set up as an owner would"],
  ['poems-pagewatt-com', 'poems.pagewatt.com', 'Poems by Emily Dickinson, AI notes and tone'],
  ['candle-pagewatt-com', 'candle.pagewatt.com', 'The Chemical History of a Candle, summaries and questions'],
  ['audiobooks-pagewatt-com', 'audiobooks.pagewatt.com', 'LibriVox recordings with transcripts'],
  ['space-images-pagewatt-com', 'space-images.pagewatt.com', 'NASA images with AI descriptions'],
  ['artworks-pagewatt-com', 'artworks.pagewatt.com', 'Cleveland Museum of Art images with AI descriptions'],
  ['math-pagewatt-com', 'math.pagewatt.com', 'Trial factoring test page; its queue holds the GIMPS work (switched off)']
];
async function demosPage() {
  const all = await Promise.all(DEMOS.map(([id]) => api('GET', `/sites/${encodeURIComponent(id)}`).catch(() => null)));
  const rows = DEMOS.flatMap(([id, domain, what], i) => {
    const jobs = ((all[i]?.jobs ?? []) as Any[]).filter(j => j.state !== 'cancelled');
    const site = `<a href="#/sites/${encodeURIComponent(id)}">${esc(domain)}</a><span class="sub">${esc(what)}</span>`;
    const open = `<a class="btn small" href="https://${domain}/" target="_blank" rel="noopener">Open site</a>`;
    if (!jobs.length) return [[site, '<span class="muted">No job</span>', '', '', '', open]];
    return jobs.map((j, k) => {
      const p = j.tasks ? 100 * j.done / j.tasks : 0;
      return [k ? '' : site, `${esc(j.name)} ${stateBadge(j.state)}`, num(j.tasks), num(j.done), `<div class="bar"><i style="width:${p}%"></i></div>`, k ? '' : open];
    });
  });
  $app.innerHTML = `${head('Demo sites', 'The demonstration sites run by the platform. They belong to no organization, so they are listed here rather than in a dashboard. Their standing orders and asks are kept by <span class="mono">node apps/demos/scripts/jobs.ts place</span>.', { at: Date.now() })}
    ${panel('Sites and jobs', table(['Site', 'Job', ['Tasks', 'r'], ['Done', 'r'], 'Progress', ''], rows), { flush: true })}`;
}

async function sitePage(id: string) {
  const s = await api('GET', `/sites/${encodeURIComponent(id)}`);
  const st = s.stats, acc = s.account, stopped = !!s.stopped;
  const cap = s.capacity as Any[];
  const kinds = ['own', 'earned', 'bought', 'sold', 'market', 'platform'];
  const capDays = [...new Set(cap.map(c => c.day))].sort();
  $app.innerHTML = `${head(esc(acc?.domain ?? id), `Site <span class="mono">${esc(id)}</span>${acc ? ` · owner ${esc(acc.email)} · registered ${when(acc.created)}` : ' · run by the platform or not registered'}`, { at: Date.now(),
      actions: `<a class="btn" href="#/sites">All websites</a><button data-stop class="${stopped ? 'primary' : 'danger'}">${stopped ? 'Restart site' : 'Stop site'}</button>` })}
    ${stopped ? `<div class="notice crit"><b>Stopped</b>&nbsp;${when(s.stopped.at)}${s.stopped.note ? ` — ${esc(s.stopped.note)}` : ''}. No leases for its visitors, and none of its jobs leased to anyone.</div>` : ''}
    <div class="grid kpis">
      ${kpi('Queued tasks', st ? num(st.tasks.queued) : '—')}${kpi('On lease', st ? num(st.tasks.leased) : '—')}${kpi('Done', st ? num(st.tasks.done) : '—', '', st ? `${num(st.tasks.verified)} verified by two contributors` : '')}
      ${kpi('Contributor keys', st ? num(st.contributors.total) : '—', '', st ? `${num(st.contributors.trusted)} trusted` : '')}
      ${kpi('Flagged keys', st ? num(st.contributors.flagged) : '—', '', st ? `${num(st.contributors.banned)} banned` : '', st?.contributors.banned ? 'crit' : '')}
      ${kpi('Account', acc ? (acc.verified ? 'Verified' : 'Unverified') : '—', '', acc ? `Idle capacity: ${esc(acc.idle)}` : '')}
    </div>
    ${panel('Jobs', table(['Job', 'State', ['Tasks', 'r'], ['Done', 'r'], ['Failed', 'r'], 'Progress', 'Created', ''], (s.jobs as Any[]).map(j => {
      const p = j.tasks ? 100 * j.done / j.tasks : 0, live = ['active', 'paused', 'preparing'].includes(j.state);
      return [`${esc(j.name)}<span class="sub mono">${esc(j.id)}</span>`, stateBadge(j.state), num(j.tasks), num(j.done), num(j.failed ?? 0), `<div class="bar"><i style="width:${p}%"></i></div>`, when(j.created),
        live ? `<span class="row" style="justify-content:flex-end">${j.state === 'active' ? `<button class="small" data-job="${esc(j.id)}" data-a="pause">Pause</button>` : j.state === 'paused' ? `<button class="small" data-job="${esc(j.id)}" data-a="resume">Resume</button>` : ''}<button class="small ghost-danger" data-job="${esc(j.id)}" data-a="cancel">Cancel</button></span>` : ''];
    }), ['No jobs on this site']), { flush: true })}
    <div style="margin-top:16px">
      ${panel('Flagged contributor keys', st ? table(['Key hash', ['Accepted', 'r'], ['Strikes', 'r'], 'State', ''], (st.flagged as Any[]).map(c => [
        `<span class="mono" title="${esc(c.who)}">${esc(short(c.who, 16))}</span>`, num(c.accepted), num(c.strikes), c.banned ? badge('banned', 'crit') : badge('flagged', 'warn'),
        `<button class="small ${c.banned ? '' : 'ghost-danger'}" data-who="${esc(c.who)}" data-ban="${c.banned ? '0' : '1'}">${c.banned ? 'Lift ban' : 'Ban'}</button>`]), ['No flagged key', 'Keys with strikes appear here.']) : empty('Queue unreachable'),
        { flush: true, foot: `Keys are shown only as SHA-256 hashes; the raw key never leaves the site's queue.<div class="row" style="margin-top:8px"><input type="text" id="who" placeholder="Ban a key by its hash (64 hex characters)" style="flex:1;min-width:220px" class="mono"><button class="small ghost-danger" data-ban-hash>Ban</button></div>` })}
    </div>
    <div style="margin-top:16px">
      ${panel('Capacity per day (14 days)', capDays.length ? table(['Day', ...kinds.map(k => [k, 'r'] as [string, string])], capDays.reverse().map(d => [d, ...kinds.map(k => { const c = cap.find(x => x.day === d && x.kind === k); return c ? `${num(c.tasks)} <span class="faint">· ${durText(c.seconds)}</span>` : '<span class="faint">—</span>'; })])) : empty('No work recorded'),
        { flush: true, hint: 'Tasks · reference work' })}
    </div>`;
  $app.querySelector<HTMLButtonElement>('[data-stop]')!.onclick = () => act(
    { title: stopped ? `Restart ${id}?` : `Stop ${id}?`, body: stopped ? 'Its visitors get work again and its jobs are leased again.' : 'No lease is served for this site\'s visitors, and none of its jobs is leased to anyone (exchange, market). Leases already out may still be submitted. Takes up to 15 seconds on every platform instance.', confirm: stopped ? 'Restart site' : 'Stop site', danger: !stopped, note: stopped ? true : 'required' },
    note => api('POST', `/controls/sites/${encodeURIComponent(id)}`, { stopped: !stopped, note }), stopped ? 'Site restarted.' : 'Site stopped.');
  $app.querySelectorAll<HTMLButtonElement>('[data-job]').forEach(b => (b.onclick = () => act(
    { title: `${b.dataset.a === 'cancel' ? 'Cancel' : b.dataset.a === 'pause' ? 'Pause' : 'Resume'} this job?`, body: b.dataset.a === 'cancel' ? 'The job stops for good. Unspent exchange credits go back to the site.' : b.dataset.a === 'pause' ? 'No new leases for this job until it is resumed.' : 'The job is leased again.', confirm: b.dataset.a === 'cancel' ? 'Cancel job' : 'Confirm', danger: b.dataset.a === 'cancel', note: true },
    note => api('POST', `/controls/sites/${encodeURIComponent(id)}/jobs/${encodeURIComponent(b.dataset.job!)}/${b.dataset.a}`, { note }), 'Job updated.')));
  const ban = (who: string, banned: boolean) => act(
    { title: banned ? 'Ban this contributor key?' : 'Lift the ban?', body: banned ? `Key hash <span class="mono">${esc(short(who, 16))}</span> gets no more work on this site, and its unchecked results are thrown out and redone.` : 'The key gets work again, with its strikes cleared.', confirm: banned ? 'Ban key' : 'Lift ban', danger: banned, note: true },
    note => api('POST', `/controls/sites/${encodeURIComponent(id)}/contributors/${who}`, { banned, note }), banned ? 'Key banned.' : 'Ban lifted.');
  $app.querySelectorAll<HTMLButtonElement>('[data-who]').forEach(b => (b.onclick = () => ban(b.dataset.who!, b.dataset.ban === '1')));
  $app.querySelector<HTMLButtonElement>('[data-ban-hash]')!.onclick = () => {
    const who = ($app.querySelector('#who') as HTMLInputElement).value.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(who)) return toast('Give the 64-character hex hash of the key (as shown on impact pages and here).', true);
    void ban(who, true);
  };
}

// ---- Controls (§9.5) ----

async function controlsPage() {
  const c = await api('GET', '/controls');
  if (lastOverview) { lastOverview.switches = { paused: c.paused, marketPaused: c.marketPaused, stoppedSites: c.stoppedSites.length }; renderStatus(lastOverview); }
  const sw = (title: string, text: string, state: string, button: string) => `<div class="switch"><div><h3>${title} ${state}</h3><p>${text}</p></div>${button}</div>`;
  $app.innerHTML = `${head('Controls', 'Kill switches and platform settings. Every change asks for confirmation and is written to the audit log.', { at: Date.now() })}
    ${panel('Kill switches', `
      ${sw('Global pause', 'The lease route hands out no work to anyone. Pages keep loading; runners get no work and ask again later. Takes up to 15 seconds on every platform instance.', c.paused ? badge('on', 'crit') : badge('off', 'ok'), `<button data-global class="${c.paused ? 'primary' : 'danger'}">${c.paused ? 'Resume everything' : 'Pause everything'}</button>`)}
      ${sw('Market', 'No auctions and no claims. Open bids stay on the book; leases already out still settle.', c.marketPaused === null ? badge('unknown') : c.marketPaused ? badge('paused', 'warn') : badge('running', 'ok'), `<button data-market class="${c.marketPaused ? 'primary' : 'ghost-danger'}">${c.marketPaused ? 'Resume market' : 'Pause market'}</button>`)}
      ${sw('Site, job, contributor key', 'Per site: open it from <a href="#/sites">Sites</a> to stop it, cancel or pause a job, or ban a contributor key by its hash.', '', '<a class="btn" href="#/sites">Open sites</a>')}
      ${sw('Buyer and order', 'Approve, reject or kill orders, and trust or block buyers (blocking kills all their open orders).', '', '<a class="btn" href="#/review">Review queue</a>')}`, { flush: true })}
    ${panel('Monthly budget (Cloudflare usage)', budgetPanel(c.budget, c.budgetUsd))}
    <div class="grid two">
      ${panel('Market fee', `<div class="row" style="justify-content:space-between"><div><div class="kpi" style="border:0;padding:0;min-height:0"><div class="value">${c.fee === null ? '—' : pct(c.fee, 2)}</div><div class="sub">${c.maxFee ? `Of each sale, at most ${pct(c.maxFee, 0)}. Applies to work settled from now on.` : 'Buyers pay sites directly, and no fee is taken.'}</div></div></div>${c.maxFee ? '<button data-fee class="primary">Change fee</button>' : ''}</div>`)}
      ${panel('Stopped sites', table(['Site', 'Since', 'Note', ''], (c.stoppedSites as Any[]).map(s => [siteLink(s.site), when(s.at), `<span class="wrap">${esc(s.note ?? '')}</span>`, `<button class="small" data-start="${esc(s.site)}">Restart</button>`]), ['No site is stopped']), { flush: true })}
    </div>`;
  $app.querySelector<HTMLButtonElement>('[data-global]')!.onclick = () => act(
    { title: c.paused ? 'Resume all work?' : 'Pause all work?', body: c.paused ? 'Contributors get work again everywhere.' : 'No contributor gets any work, on any site, until you resume. Use it for incidents and drills.', confirm: c.paused ? 'Resume everything' : 'Pause everything', danger: !c.paused, note: c.paused ? true : 'required' },
    note => api('POST', '/controls/pause', { paused: !c.paused, note }), c.paused ? 'Work resumed.' : 'Global pause is on.');
  $app.querySelector<HTMLButtonElement>('[data-market]')!.onclick = () => marketPause(!c.marketPaused);
  $app.querySelector<HTMLButtonElement>('[data-fee]')?.addEventListener('click', () => void feeDialog(c.fee ?? 0, c.maxFee));
  $app.querySelector<HTMLButtonElement>('[data-budget]')!.onclick = () => void budgetDialog(c.budgetUsd);
  $app.querySelector<HTMLButtonElement>('[data-budget-check]')!.onclick = async () => {
    try { await api('POST', '/controls/budget/check', {}); toast('Usage read from Cloudflare.'); void controlsPage(); } catch (e) { toast((e as Error).message, true); }
  };
  $app.querySelectorAll<HTMLButtonElement>('[data-start]').forEach(b => (b.onclick = () => act(
    { title: `Restart ${b.dataset.start}?`, body: 'Its visitors get work again and its jobs are leased again.', confirm: 'Restart site', note: true },
    note => api('POST', `/controls/sites/${encodeURIComponent(b.dataset.start!)}`, { stopped: false, note }), 'Site restarted.')));
}

/** The budget guard (platform budget.ts): usage past the Workers Paid plan this month, and the hold. */
function budgetPanel(b: Any, usd: number): string {
  const money = (x: number) => `$${(x ?? 0).toFixed(2)}`;
  const state = !b || !b.configured
    ? `<div class="notice warn"><b>Not configured.</b> Nothing caps the Cloudflare bill until the platform has two secrets: <span class="mono">CF_ACCOUNT_ID</span> and <span class="mono">CF_ANALYTICS_TOKEN</span> (an API token with Account Analytics: Read only).</div>`
    : b.held ? `<div class="notice crit"><b>Budget reached: work is on hold.</b> Browsers take no tasks until the 1st (UTC) or until you raise the budget.</div>`
    : b.error ? `<div class="notice warn"><b>Last check failed:</b> ${esc(b.error)}. The previous decision stands.</div>` : '';
  const lines = (b?.lines ?? []) as Any[];
  return `${state}
    <div class="row" style="justify-content:space-between;align-items:flex-start">
      <div class="kpi" style="border:0;padding:0;min-height:0"><div class="value">${money(b?.overageUsd)} <span class="muted" style="font-size:.5em">of ${money(usd)}</span></div>
        <div class="sub">Usage past the $5 plan this month${b?.projectedUsd ? `, projected ${money(b.projectedUsd)} by month end` : ''}. Checked hourly${b?.checked ? `, last ${when(b.checked)}` : ''}. At the budget, every lease answers "no work" until the 1st (UTC). Email at 80%.</div></div>
      <div class="row"><button data-budget-check>Check now</button><button data-budget class="primary">Change budget</button></div>
    </div>
    ${lines.length ? table(['Line', 'Used this month', 'Included', 'Cost past plan'], lines.map(l => [esc(l.label), Math.round(l.used).toLocaleString('en'), Number(l.included).toLocaleString('en'), money(l.usd)]), ['No usage read yet']) : ''}`;
}

async function budgetDialog(current: number) {
  clearTimeout(timer);
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<form class="modal"><h3>Monthly budget</h3><div class="body">
    <p class="muted" style="margin-top:4px">USD of Cloudflare usage past the $5 plan per month. When usage reaches it, every lease answers "no work" until the 1st (UTC). Raising it above this month's usage resumes work at once.</p>
    <div class="field"><label for="usd">Budget (USD)</label><input id="usd" type="number" min="0" max="10000" step="1" value="${current}" required style="width:140px"></div>
    <div class="field"><label for="note">Note for the audit log (optional)</label><textarea id="note" maxlength="500"></textarea></div></div>
    <div class="foot"><button type="button" data-x="cancel">Cancel</button><button class="primary">Save budget</button></div></form>`;
  document.body.appendChild(bg);
  const form = bg.querySelector('form')!;
  const close = () => { bg.remove(); void route(); };
  bg.querySelector<HTMLButtonElement>('[data-x=cancel]')!.onclick = close;
  form.onsubmit = async e => {
    e.preventDefault();
    const v = Number((form.querySelector('#usd') as HTMLInputElement).value);
    if (!(v >= 0 && v <= 10_000)) return toast('Give a budget from 0 to 10000 USD.', true);
    try { await api('POST', '/controls/budget', { usd: v, note: (form.querySelector('#note') as HTMLTextAreaElement).value }); toast(`Budget set to $${v}.`); close(); }
    catch (err) { toast((err as Error).message, true); }
  };
  (form.querySelector('#usd') as HTMLInputElement).focus();
}

// ---- Alerts (§9.6) ----

async function alertsPage() {
  const a = await api('GET', '/alerts');
  counts.alerts = (a.alerts as Any[]).filter(x => x.level !== 'info').length;
  counts.critical = (a.alerts as Any[]).some(x => x.level === 'critical');
  $app.innerHTML = `${head('Alerts', 'Computed when you open this page: switches, review queue, market activity, receipts, ledger balance and verification on the busiest sites. These alerts are not emailed. The monthly budget, and new accounts, websites and first orders, are.', { at: a.at })}
    ${panel(`${(a.alerts as Any[]).length} alert${(a.alerts as Any[]).length === 1 ? '' : 's'}`, (a.alerts as Any[]).length ? (a.alerts as Any[]).map(alertRow).join('') : empty('All clear', 'Nothing needs attention.'), { flush: true,
      foot: 'Verification alerts use the queue health read on Work & quality (at most every 10 minutes): open it to refresh them.' })}`;
}

// ---- Speed tests (bench.pagewatt.com, platform speed.ts) ----

async function speedPage() {
  const s = await api('GET', '/speed') as { results: number; classes: Any[]; gpus: Any[]; latest: Any[] };
  const x = (v: number | null) => v == null ? '–' : `${v.toFixed(2)}×`;
  const name: Record<string, string> = { computer: 'Computer', phone: 'Phone', tablet: 'Tablet' };
  $app.innerHTML = `${head('Speed tests', 'Results sent from the GPU speed test at <a href="https://bench.pagewatt.com/" target="_blank" rel="noopener">bench.pagewatt.com</a>, as a multiple of the reference laptop at full GPU (first and last minute). Only this console lists them; each visitor sees the results kept in their own browser.', { at: Date.now() })}
    ${panel('By device type', table(['Device', 'Results', 'First minute (median)', 'Last minute (median)'], s.classes.map(c => [esc(name[c.class] ?? c.class), String(c.results), x(c.speed), x(c.sustained)]), ['No result']), { flush: true })}
    ${panel('By graphics processor', table(['GPU', 'Device', 'Results', 'First minute', 'Last minute'], s.gpus.map(g => [esc(g.gpu), esc(name[g.class] ?? g.class), String(g.results), x(g.speed), x(g.sustained)]), ['No result']), { flush: true })}
    ${panel('Latest results', table(['Sent', 'Device', 'System', 'GPU', 'First minute', 'Last minute', 'Length'], s.latest.map(r => [when(r.created), esc(name[r.class] ?? r.class), esc(`${r.os}, ${r.browser}`), esc(r.gpu) + (r.f16 ? ' <span class="sub">shader-f16</span>' : ''), x(r.speed), x(r.sustained), `${Math.round(r.seconds / 60 * 10) / 10} min`]), ['No result']), { flush: true })}`;
}

// ---- Private requests (contact.ts) ----

async function messagesPage() {
  const { messages } = await api('GET', '/contact') as { messages: Any[] };
  const topic: Record<string, string> = { privacy: 'Personal data', legal: 'Legal notice', abuse: 'Abuse' };
  $app.innerHTML = `${head('Messages', 'Private requests sent through pagewatt.com/contact/. Support takes place on the <a href="https://github.com/PageWatt/pagewatt/discussions" target="_blank" rel="noopener">public forum</a>. An answer is emailed from PageWatt, without your own address.', { at: Date.now() })}
    ${panel('Requests', table(['Received', 'Subject', 'From', 'Message', 'State', ''], messages.map(m => [when(m.created), esc(topic[m.topic] ?? m.topic), esc(m.email),
      `<span class="wrap" style="white-space:pre-wrap">${esc(m.message)}</span>${m.reply ? `<span class="sub wrap" style="white-space:pre-wrap">Answer: ${esc(m.reply)}</span>` : ''}`, badge(m.state, m.state === 'open' ? 'warn' : m.state === 'answered' ? 'ok' : ''),
      m.state === 'open' ? `<span class="row"><button class="small primary" data-reply="${esc(m.id)}">Answer</button><button class="small" data-close="${esc(m.id)}">Close</button></span>` : '']), ['No request']), { flush: true, hint: 'Open requests first · erased one year after closing' })}`;
  $app.querySelectorAll<HTMLButtonElement>('[data-reply]').forEach(b => (b.onclick = async () => {
    const c = await confirmAction({ title: 'Answer this request', confirm: 'Send the answer', body: '<div class="field"><label for="answer">Answer</label><textarea id="answer" rows="8" maxlength="10000" required></textarea></div>' });
    if (!c) return;
    try { await api('POST', `/contact/${b.dataset.reply}/reply`, { text: String(c.fields.answer ?? '') }); toast('Answer sent.'); void route(); } catch (e) { toast((e as Error).message, true); }
  }));
  $app.querySelectorAll<HTMLButtonElement>('[data-close]').forEach(b => (b.onclick = () => act({ title: 'Close without an answer?', body: 'Use this for spam or requests that need no answer.', confirm: 'Close' },
    () => api('POST', `/contact/${b.dataset.close}/close`, {}), 'Closed.')));
}

// ---- Audit log (§9.5) ----

async function auditPage() {
  const r = await api('GET', '/audit?limit=200');
  const entries = r.entries as Any[];
  $app.innerHTML = `${head('Audit log', 'Every admin action, newest first. Actions run with the review script (apps/platform/scripts/review.ts) or the API directly, outside this console\'s logged routes, are not listed.', { at: Date.now() })}
    ${panel('Actions', table(['Time', 'Who', 'Action', 'Target', 'Note', 'Detail'], entries.map(e => [when(e.at), esc(e.who), `<span class="mono">${esc(e.action)}</span>`, `<span class="mono">${esc(short(e.target ?? '', 40))}</span>`, `<span class="wrap">${esc(e.note ?? '')}</span>`, e.detail ? `<span class="mono small">${esc(e.detail)}</span>` : '']), ['No admin action yet']),
      { flush: true, hint: `${entries.length} shown (latest 200)` })}`;
}

// ---- History (§9.7) ----

let histDays = 90;
let histMetric = 'seconds';
async function historyPage() {
  const h = await api('GET', `/history?days=${histDays}`);
  const rows = h.rows as Any[];
  const pick: Record<string, [string, (v: number) => string, boolean]> = {
    seconds: ['Reference work by mode', durText, true], tasks: ['Tasks by mode', v => nf(v), true],
    contributors: ['Contributors (unique keys)', v => nf(v), false], sites_active: ['Active sites', v => nf(v), false],
    market_gmv_usd: ['Market volume (USD)', v => usd(v), false], market_fee_usd: ['Platform fees (USD)', v => usd(v), false]
  };
  const [title, fmt, byMode] = pick[histMetric]!;
  const cols = rows.map(r => ({ label: String(r.day), values: byMode ? Object.fromEntries(MODES.map(k => [k, Number(r[`${histMetric}:${k}`] ?? 0)])) : { v: Number(r[histMetric] ?? 0) } }));
  const columns = (h.columns as string[]);
  $app.innerHTML = `${head('History', 'Daily rollups (UTC days), written once a day after midnight by the platform\'s cron trigger. Today is not included.', { at: Date.now(),
      actions: `<span class="seg">${[30, 90, 365].map(d => `<button data-hd="${d}" class="${d === histDays ? 'on' : ''}">${d} d</button>`).join('')}</span><a class="btn" href="/api/history?days=${histDays}&format=csv" download>Download CSV</a>` })}
    <section class="panel"><div class="toolbar"><select id="metric">${Object.entries(pick).map(([k, v]) => `<option value="${k}" ${k === histMetric ? 'selected' : ''}>${v[0]}</option>`).join('')}</select><span class="faint small">${rows.length} day${rows.length === 1 ? '' : 's'} rolled up</span></div>
      <div class="panel-body">${byMode ? legend(MODES) : ''}${bars(cols, byMode ? MODES : ['v'], fmt, byMode ? MODE_COLOR : { v: 'var(--s1)' }, byMode ? MODE_LABEL : { v: title })}</div></section>
    ${panel('All metrics', rows.length ? table(columns.map(c => (c === 'day' ? c : [c, 'r'] as [string, string])), [...rows].reverse().map(r => columns.map(c => (c === 'day' ? esc(r[c]) : r[c] === undefined ? '' : nf(Number(r[c]), Number(r[c]) % 1 ? 3 : 0))))) : empty('No rollup yet', 'The first one is written after the next midnight UTC.'),
      { flush: true, hint: 'Same data as the CSV' })}`;
  $app.querySelectorAll<HTMLButtonElement>('[data-hd]').forEach(b => (b.onclick = () => { histDays = Number(b.dataset.hd); void route(); }));
  $app.querySelector<HTMLSelectElement>('#metric')!.onchange = e => { histMetric = (e.target as HTMLSelectElement).value; void route(); };
}

// ---- Start ----

void (async () => {
  api('GET', '/me').then(me => { $who.textContent = me.email; }).catch(() => {});
  if (!location.hash) history.replaceState(null, '', '#/overview');
  // Counts for the navigation, once, when the first page is not the overview.
  if (!location.hash.startsWith('#/overview')) api('GET', '/overview').then(o => { lastOverview = o; renderStatus(o); renderNav(page); }).catch(() => {});
  await route();
})();
