// Home page pieces: the animated consent → meter illustration, the readers' network field, and live
// numbers read from the public API (no keys, no cookies; CORS-open GETs only).

import { reducedMotion } from './util.ts';

const API = 'https://api.pagewatt.com';
const $ = <T extends Element = HTMLElement>(s: string, root: ParentNode = document) => root.querySelector<T>(s);
const $$ = <T extends Element = HTMLElement>(s: string, root: ParentNode = document) => [...root.querySelectorAll<T>(s)];
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Runs only while the element is on screen and the tab is visible: the same rule as the runner. */
function whileVisible(el: Element, onChange: (visible: boolean) => void) {
  let inView = false;
  const update = () => onChange(inView && document.visibilityState === 'visible');
  new IntersectionObserver(([e]) => { inView = !!e?.isIntersecting; update(); }, { threshold: 0.2 }).observe(el);
  document.addEventListener('visibilitychange', update);
}

// ---- The meter illustration ----
const JOBS = ['search index', 'search index', 'podcast transcript', 'search index'];

function mock(el: HTMLElement) {
  const fill = $('.meter__bar', el), count = $('[data-count]', el), job = $('[data-job]', el);
  const chips = $$('[data-for]', el.parentElement ?? document);
  let tasks = 0, running = false, loop = 0;
  const state = (s: string) => {
    el.dataset.state = s;
    chips.forEach(c => c.toggleAttribute('data-on', (c.dataset.for ?? '').split(' ').includes(s)));
  };
  const show = (n: number, f: number) => {
    if (count) count.textContent = `${n} task${n === 1 ? '' : 's'} done`;
    fill?.style.setProperty('--fill', `${Math.round(f * 100)}%`);
  };
  // Each caption chip is a button that jumps to its step (with reduced motion: shows that step, still).
  const STILL = ['consent', 'working', 'hidden', 'mini'];
  chips.forEach((c, i) => c.addEventListener('click', () => {
    if (reducedMotion() || !running) { state(STILL[i]!); show(48, 0.62); return; }
    void run(++loop, i);
  }));
  if (reducedMotion()) { state('working'); show(48, 0.62); return; }

  /** One loop of the illustration, from step `from` (-1 the page alone, 0 asked first, 1 meter, 2 hidden, 3 not invasive). */
  const run = async (id: number, from = 0) => {
    const alive = () => running && id === loop;
    const range = $('.meter__range', el), limit = $('[data-limit]', el);
    range?.style.setProperty('--lim', '30%'); if (limit) limit.textContent = '30%';
    if (job && from > 0) job.textContent = JOBS[0]!;
    if (from <= 0) {
      tasks = 0; show(0, 0);
      // A full loop opens on the page alone; a click on step 1 goes straight to the question.
      if (from < 0) { state('reading'); await sleep(1600); if (!alive()) return; }
      state('consent'); await sleep(2600); if (!alive()) return;
      state('accept'); await sleep(650); if (!alive()) return;
    }
    if (from <= 1) {
      state('working'); tasks = 0; show(0, 0);
      if (job) job.textContent = JOBS[Math.floor(Math.random() * JOBS.length)]!;
      for (let i = 0; i < 14; i++) {
        await sleep(420); if (!alive()) return;
        tasks += 1 + Math.floor(Math.random() * 4);
        show(tasks, Math.min(1, (i + 1) / 16));
      }
    } else {
      tasks = 36; show(tasks, 14 / 16);
    }
    if (from <= 2) { state('hidden'); await sleep(2400); if (!alive()) return; }
    // Not invasive: work resumes, the reader lowers the limit, then minimizes the meter to a dot.
    state('lower');
    for (let i = 14; i < 16; i++) { await sleep(420); if (!alive()) return; tasks += 2; show(tasks, (i + 1) / 16); }
    range?.style.setProperty('--lim', '10%'); if (limit) limit.textContent = '10%';
    await sleep(1800); if (!alive()) return;
    state('mini'); await sleep(2600); if (!alive()) return;
    void run(id, -1);
  };
  whileVisible(el, v => {
    if (v === running) return;
    running = v;
    if (v) void run(++loop, -1);
  });
}

// ---- The network field: an illustration of where readers' capacity goes ----
function net(el: HTMLElement) {
  const cols = Number(el.dataset.cols ?? 24), rows = Number(el.dataset.rows ?? 9);
  el.style.setProperty('--cols', String(cols));
  // Shares are illustrative, not data (the caption says so).
  const kinds: Array<[string, number]> = [['own', 0.4], ['exchange', 0.16], ['market', 0.16]];
  const cells: string[] = [];
  for (let i = 0; i < cols * rows; i++) {
    let r = Math.random(), k = '';
    for (const [name, p] of kinds) { if (r < p) { k = name; break; } r -= p; }
    cells.push(`<i${k ? ` data-k="${k}" style="--t:${(Math.random() * 3.2).toFixed(2)}s"` : ''}></i>`);
  }
  el.innerHTML = cells.join('');
  if (!reducedMotion()) whileVisible(el, v => el.classList.toggle('is-live', v));
}

// ---- Live numbers ----
const getJson = async (path: string) => {
  const r = await fetch(API + path, { headers: { accept: 'application/json' }, cache: 'no-cache' });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
};
const fmt = (n: number, d = 0) => n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });
const usd = (n: number) => n === 0 ? '$0' : n < 0.01 ? `$${n.toPrecision(2)}` : `$${fmt(n, 2)}`;

function put(name: string, value: string) { $$(`[data-live-field="${name}"]`).forEach(e => { e.textContent = value; }); }

async function live() {
  const box = $('[data-live]');
  if (!box) return;
  const results = await Promise.allSettled([
    getJson('/v1/market').then((m: { fee: number; interval: number; usdPerReferenceHour: number | null; markets: unknown[]; book: { bids: unknown[]; asks: unknown[] }; last24h: { referenceHours: number; usd: number } }) => {
      put('market.fee', `${fmt(m.fee * 100, m.fee * 100 % 1 ? 1 : 0)}%`);
      put('market.price', m.usdPerReferenceHour === null ? 'No trade yet' : `${usd(m.usdPerReferenceHour)}`);
      put('market.price.note', m.usdPerReferenceHour === null ? 'Last clearing price: none recorded yet. An auction takes place only when there are bids and idle readers.' : 'Last clearing price, per reference GPU-hour.');
      put('market.day', `${usd(m.last24h.usd)}`);
      put('market.day.note', `${fmt(m.last24h.referenceHours, 2)} reference hours traded in the last 24 hours. ${m.markets.length} open market${m.markets.length === 1 ? '' : 's'}, ${m.book.bids.length} bid level${m.book.bids.length === 1 ? '' : 's'}.`);
    }),
    getJson('/v1/network').then((n: { total: { tasks: number; byPurpose: Record<'own' | 'exchange' | 'market', { tasks: number }> }; sites: { contributing30Days: number } }) => {
      const p = n.total.byPurpose;
      put('net.market', fmt(p.market?.tasks ?? 0));
      put('net.market.note', `tasks completed for buyers through the market; ${fmt(p.own?.tasks ?? 0)} for sites' own jobs and ${fmt(p.exchange?.tasks ?? 0)} for other sites through the exchange.`);
      put('net.tasks', fmt(n.total.tasks));
      put('net.note', `tasks completed by readers' browsers for sites and buyers; ${fmt(n.sites.contributing30Days)} site${n.sites.contributing30Days === 1 ? '' : 's'} with readers lending in the last 30 days.`);
    })
  ]);
  const ok = results.filter(r => r.status === 'fulfilled').length;
  box.dataset.liveState = ok === results.length ? 'ok' : ok ? 'partial' : 'down';
  const status = $('[data-live-status]');
  if (status) status.textContent = ok ? `Live from api.pagewatt.com, ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : 'Live numbers are unavailable right now; the figures below are the last measured ones.';
}

export function start() {
  $$('[data-mock]').forEach(mock);
  $$('[data-net]').forEach(net);
  void live();
}
