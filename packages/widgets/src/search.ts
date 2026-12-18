// <pagewatt-search>: semantic search over a site, with an index built by its own readers.
//
//   <script src="https://cdn.pagewatt.com/search.js" defer></script>
//   <pagewatt-search site="demo" job="<job id>" catalog="/catalog.json"></pagewatt-search>
//
// job="latest" (or no job): the site's current search index, so re-indexing needs no page change.
//
// catalog (optional; default: the job's own catalog on the platform): JSON array of { ref, title, url, text } — one entry per indexed passage, ref = the
// task ref given when the job was created ("<article>#<n>"). Optional attribute: api.
//
// The query is embedded in the visitor's browser with the job's own pinned model (CPU build,
// loaded on first focus); until then, and for passages not indexed yet, keyword matching fills in.
//
// Styling: inherits the page's text color; link and focus colors follow prefers-color-scheme. A site
// can set --pagewatt-font, -text, -muted, -border, -bg, -link, -focus, -bar and -radius (documented in
// pagewatt.com/docs/search-widget/).

import type { JobSpec, JobStatus } from '@pagewatt/spec';
import { Sandbox } from '@pagewatt/runner/sandbox';

interface Passage { ref: string; title: string; url: string; text: string }
interface Hit { title: string; url: string; snippet: string; score: number }

const CSS = `
:host { display: block; font-family: var(--pagewatt-font, system-ui, -apple-system, "Segoe UI", sans-serif); color: var(--pagewatt-text, inherit);
  --k: var(--pagewatt-link, #1d4ed8); --f: var(--pagewatt-focus, #2563eb); --g: var(--pagewatt-bar, #2563eb);
  --m: var(--pagewatt-muted, color-mix(in srgb, currentColor 66%, transparent)); --l: var(--pagewatt-border, color-mix(in srgb, currentColor 28%, transparent)); }
@media (prefers-color-scheme: dark) { :host { --k: var(--pagewatt-link, #93c5fd); --f: var(--pagewatt-focus, #60a5fa); --g: var(--pagewatt-bar, #3b82f6); } }
* { box-sizing: border-box; }
input { width: 100%; font: inherit; font-size: 17px; min-height: 44px; padding: 10px 12px; color: inherit; background: var(--pagewatt-bg, transparent);
  border: 1px solid var(--l); border-radius: var(--pagewatt-radius, 8px); }
input::placeholder { color: var(--m); opacity: 1; }
input:focus-visible { outline: 2px solid var(--f); outline-offset: 1px; }
.status { font-size: 13px; color: var(--m); margin: 6px 2px 10px; min-height: 1.2em; }
.bar { height: 4px; background: color-mix(in srgb, currentColor 12%, transparent); border-radius: 2px; overflow: hidden; margin-top: 4px; max-width: 260px; }
.bar i { display: block; height: 100%; background: var(--g); }
ol { list-style: none; padding: 0; margin: 0; }
li { padding: 10px 2px; border-top: 1px solid color-mix(in srgb, currentColor 14%, transparent); }
li a { font-weight: 600; font-size: 16px; color: var(--k); text-underline-offset: 2px; }
li a:focus-visible { outline: 2px solid var(--f); outline-offset: 2px; border-radius: 2px; }
li p { margin: 4px 0 0; font-size: 14px; color: color-mix(in srgb, currentColor 82%, transparent); }
.kind { font-size: 12px; color: var(--m); margin: 0 2px 4px; }
`;

const tokens = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g)?.filter(w => w.length > 2 && !STOP.has(w)) ?? [];
const STOP = new Set('the and for with that this was were are his her they them you your not but from had have has who what when where which into out off one all its'.split(' '));

class PageWattSearch extends HTMLElement {
  private root = this.attachShadow({ mode: 'open' });
  private input!: HTMLInputElement;
  private statusEl!: HTMLElement;
  private list!: HTMLElement;
  private catalog: Passage[] = [];
  private vectors = new Map<string, Float32Array>();
  private status: JobStatus | null = null;
  private spec: JobSpec | null = null;
  private sandbox: Sandbox | null = null;
  private modelReady: Promise<boolean> | null = null;
  private modelNote = '';
  private lastFetch = 0;
  /** The job id, once "latest" is resolved. */
  private job = '';

  private get api() { return (this.getAttribute('api') ?? 'https://api.pagewatt.com').replace(/\/$/, ''); }
  private get base() { return `${this.api}/v1/sites/${encodeURIComponent(this.getAttribute('site') ?? '')}/jobs/${encodeURIComponent(this.job)}`; }

  connectedCallback() {
    this.root.innerHTML = `<style>${CSS}</style>
      <input type="search" placeholder="${this.getAttribute('placeholder') ?? 'Search by meaning, e.g. “a story about patience”'}" aria-label="Search">
      <div class="status" aria-live="polite"></div><div class="kind"></div><ol></ol>`;
    this.input = this.root.querySelector('input')!;
    this.statusEl = this.root.querySelector('.status')!;
    this.list = this.root.querySelector('ol')!;
    let timer: ReturnType<typeof setTimeout>;
    this.input.addEventListener('focus', () => { void this.loadModel(); void this.refresh(); }, { once: false });
    this.input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => void this.search(), 250); });
    void this.start();
  }

  disconnectedCallback() { this.sandbox?.kill('removed'); }

  private async start() {
    try {
      this.job = this.getAttribute('job') || 'latest';
      if (this.job === 'latest') {
        const r = await fetch(this.base);
        if (!r.ok) return this.showStatus(r.status === 404 ? "This site's search index isn't built yet." : `Search is unavailable right now (${r.status}).`);
        this.job = ((await r.json()) as JobStatus).id;
      }
      const [catalog, spec] = await Promise.all([
        fetch(this.getAttribute('catalog') ?? `${this.base}/catalog`).then(r => r.json() as Promise<Passage[]>),
        fetch(`${this.base}/spec`).then(r => (r.ok ? (r.json() as Promise<JobSpec>) : null))
      ]);
      this.catalog = catalog;
      this.spec = spec;
      await this.refresh(true);
    } catch (e) {
      this.showStatus(`Search is unavailable right now (${(e as Error).message}).`);
    }
  }

  /** Fetches progress, and the vectors when readers have added some. At most once a minute. */
  private async refresh(force = false) {
    if (!force && Date.now() - this.lastFetch < 60_000) return;
    this.lastFetch = Date.now();
    const st = await fetch(this.base).then(r => (r.ok ? (r.json() as Promise<JobStatus>) : null)).catch(() => null);
    if (st && (force || st.done !== this.status?.done)) {
      const all = new Map<string, Float32Array>();
      for (let after = -1; ;) {
        const page = await fetch(`${this.base}/results?after=${after}&limit=1000`).then(r => r.json()) as { results: Array<{ seq: number; ref: string; output: unknown }> };
        for (const r of page.results) all.set(r.ref, unit(Float32Array.from((r.output as number[]).flat(4) as number[])));
        if (page.results.length < 1000) break;
        after = page.results[page.results.length - 1]!.seq;
      }
      this.vectors = all;
    }
    this.status = st;
    this.showStatus();
  }

  private showStatus(text?: string) {
    if (text) { this.statusEl.textContent = text; return; }
    const total = this.status?.tasks ?? this.catalog.length;
    const n = this.vectors.size;
    const pct = total ? n / total : 0;
    this.statusEl.innerHTML = `Search index built by this site's readers: <b>${n} of ${total}</b> passages${n < total ? ' so far' : ''}.${this.modelNote ? ' ' + this.modelNote : ''}
      <div class="bar"><i style="width:${Math.round(pct * 100)}%"></i></div>`;
  }

  private loadModel(): Promise<boolean> {
    if (this.modelReady) return this.modelReady;
    if (!this.spec?.model.dtype.wasm) return (this.modelReady = Promise.resolve(false));
    this.sandbox = new Sandbox();
    this.sandbox.onProgress = (l, t) => { this.modelNote = `Loading search model: ${Math.round(l / 1e6)} of ${Math.round(t / 1e6)} MB.`; this.showStatus(); };
    this.modelNote = 'Loading search model…';
    this.showStatus();
    this.modelReady = this.sandbox.load(this.spec, 'wasm').then(
      () => { this.modelNote = ''; this.showStatus(); void this.search(); return true; },
      e => { this.modelNote = `Smart search unavailable (${(e as Error).message}); using keywords.`; this.showStatus(); return false; }
    );
    return this.modelReady;
  }

  private searchId = 0;
  private async search() {
    const q = this.input.value.trim();
    const id = ++this.searchId;
    if (!q) { this.render([], ''); return; }
    const keyword = this.keywordHits(q);
    const smart = this.sandbox?.alive && this.modelReady && (await Promise.race([this.modelReady, Promise.resolve(false)]));
    if (!smart || this.vectors.size === 0) { this.render(keyword, 'Keyword matches'); return; }
    const out = await this.sandbox!.run([q]).catch(() => null);
    if (id !== this.searchId) return; // a newer query is running
    const first = out?.outcomes[0];
    if (!first || !('output' in first)) { this.render(keyword, 'Keyword matches'); return; }
    const qv = unit(Float32Array.from((first.output as number[]).flat(4) as number[]));
    const byArticle = new Map<string, Hit>();
    for (const p of this.catalog) {
      const v = this.vectors.get(p.ref);
      if (!v) continue;
      const score = dot(qv, v);
      const key = p.url;
      if ((byArticle.get(key)?.score ?? -2) < score) byArticle.set(key, { title: p.title, url: p.url, snippet: p.text, score });
    }
    const hits = [...byArticle.values()].sort((a, b) => b.score - a.score).slice(0, 6);
    const missing = this.catalog.length - this.vectors.size;
    this.render(hits, missing > 0 ? `Closest in meaning (${missing} passages not indexed yet)` : 'Closest in meaning');
  }

  private keywordHits(q: string): Hit[] {
    const words = tokens(q);
    if (!words.length) return [];
    const byArticle = new Map<string, Hit>();
    for (const p of this.catalog) {
      const hay = (p.title + ' ' + p.text).toLowerCase();
      const score = words.reduce((s, w) => s + (hay.includes(w) ? 1 : 0), 0) / words.length;
      if (score > 0 && (byArticle.get(p.url)?.score ?? 0) < score) byArticle.set(p.url, { title: p.title, url: p.url, snippet: p.text, score });
    }
    return [...byArticle.values()].sort((a, b) => b.score - a.score).slice(0, 6);
  }

  private render(hits: Hit[], kind: string) {
    this.root.querySelector('.kind')!.textContent = hits.length ? kind : this.input.value.trim() ? 'No matches.' : '';
    this.list.innerHTML = hits.map(h => `<li><a href="${attr(h.url)}">${esc(h.title)}</a><p>${esc(h.snippet.slice(0, 180))}${h.snippet.length > 180 ? '…' : ''}</p></li>`).join('');
  }
}

function unit(v: Float32Array) { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return v.map(x => x / n); }
function dot(a: Float32Array, b: Float32Array) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!; return s; }
const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const attr = (u: string) => (/^(https?:\/\/|\/)/.test(u) ? esc(u) : '#');

if (!customElements.get('pagewatt-search')) customElements.define('pagewatt-search', PageWattSearch);
