// The "Manage downloads" panel: PageWatt data on this site, in two columns (Models, Jobs), each row with a
// checkbox, "Select all" per column and overall, "Delete selected" with a confirmation inside the panel,
// and "Delete everything". Served alone as cdn.pagewatt.com/manage.js and loaded by runner.js only when
// the visitor asks (runner.js stays small); PageWatt's own apps import it as @pagewatt/runner/manage.
//
// Browsers keep each website's storage apart, so this lists and deletes only this site's PageWatt data.
// On other people's websites it touches only names that start with "pagewatt" (plus WebLLM's stored files
// of the models PageWatt downloaded there), never the site's own data.
// Docs: pagewatt.com/docs/wipe/

import { WEBLLM_LIBS } from '@pagewatt/spec';
import { apply, items, jobRecords, mb, plan, type Item, type Scan } from './manage.ts';
import { isOurs, wipe as wipeAll } from './wipe.ts';
export * from './manage.ts';

export interface ManagerOptions {
  /** Shown in the title (default: this page's host name). */
  host?: string;
  /**
   * "Delete everything": defaults to removing every PageWatt name on this site (PageWatt.wipe() without
   * the runner). The runner passes its own, which also stops work and forgets the key's server stats.
   */
  wipe?: () => Promise<unknown>;
  /**
   * Storage that belongs to PageWatt on this origin besides the "pagewatt*" names: only for PageWatt's own
   * sites (e.g. pagewatt.com's local assistant: { caches: ['transformers-cache'], webllm: true }).
   */
  own?: { caches?: string[]; webllm?: boolean };
  /** light, dark, or auto (default: the page's data-theme, else the system setting). */
  theme?: 'light' | 'dark' | 'auto';
}

const g = globalThis as any;
const safe = async <T>(f: () => T | Promise<T>, fallback: T): Promise<T> => { try { return await f(); } catch { return fallback; } };
const libs = Object.fromEntries(Object.entries(WEBLLM_LIBS).map(([id, l]) => [l.url, id]));

function idbOpen(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(name);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('blocked'));
  });
}
const done = (r: IDBRequest | IDBTransaction) => new Promise<void>((resolve, reject) => {
  if ('oncomplete' in r) { r.oncomplete = () => resolve(); r.onerror = () => reject(r.error); }
  else { (r as IDBRequest).onsuccess = () => resolve(); (r as IDBRequest).onerror = () => reject((r as IDBRequest).error); }
});

/** Reads what PageWatt stored for this site. */
export async function scan(own: ManagerOptions['own'] = {}): Promise<Scan> {
  const local: Record<string, string> = {};
  await safe(() => {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && isOurs(k)) local[k] = localStorage.getItem(k) ?? '';
    }
  }, undefined);
  const mine = (n: string) => isOurs(n) || !!own.caches?.includes(n) || (!!own.webllm && n.startsWith('webllm'));
  const files: Scan['files'] = [];
  for (const name of (await safe(() => g.caches?.keys() as Promise<string[]>, [] as string[]) ?? []).filter(mine)) {
    const cache: Cache = await g.caches.open(name);
    for (const req of await safe(() => cache.keys(), [] as readonly Request[])) {
      const res = await safe(() => cache.match(req), undefined);
      let bytes: number | null = Number(res?.headers.get('content-length')) || null;
      // No recorded size (older entries): the blob's size, which the browser knows without reading it.
      if (bytes === null && res) bytes = await safe(async () => (await res.blob()).size, null);
      files.push({ cache: name, url: req.url, bytes });
    }
  }
  const dbNames = (await safe(() => g.indexedDB?.databases?.() as Promise<Array<{ name?: string }>>, []) ?? []).map(d => d.name ?? '').filter(Boolean);
  // WebLLM keeps model files in IndexedDB ("webllm/model", …). On a site that isn't PageWatt's, only the
  // files of models PageWatt downloaded there are listed: the site may use WebLLM for itself.
  const ours = new Set<string>([...Object.values(jobRecords(local)).map(j => j.i), ...await safe(() => JSON.parse(local['pagewatt:cached'] ?? '[]') as string[], [])]);
  const idbKeys: Scan['idbKeys'] = [];
  for (const db of dbNames.filter(n => n.startsWith('webllm'))) {
    await safe(async () => {
      const d = await idbOpen(db);
      try {
        for (const store of [...d.objectStoreNames]) {
          const req = d.transaction(store, 'readonly').objectStore(store).getAllKeys();
          await done(req);
          for (const key of req.result) {
            if (typeof key !== 'string') continue;
            const hf = /^https:\/\/huggingface\.co\/([^/]+\/[^/]+)\//.exec(key);
            if (own.webllm || (hf && ours.has(hf[1]!)) || (libs[key] && ours.has(libs[key]!))) idbKeys.push({ db, store, key });
          }
        }
      } finally { d.close(); }
    }, undefined);
  }
  return { files, idbKeys, dbs: dbNames.filter(isOurs), local, libs };
}

const browserApply = (parts: Parameters<typeof apply>[0]) => apply(parts, {
  local: (() => { try { return localStorage; } catch { return null; } })(),
  caches: g.caches ?? null,
  deleteKeys: async (db, store, keys) => {
    const d = await idbOpen(db);
    try { const tx = d.transaction(store, 'readwrite'); for (const k of keys) tx.objectStore(store).delete(k); await done(tx); } finally { d.close(); }
  },
  deleteDb: db => new Promise<void>(resolve => {
    const r = indexedDB.deleteDatabase(db);
    r.onsuccess = r.onerror = r.onblocked = () => resolve();
  })
});

const usage = () => safe(async () => (await navigator.storage.estimate()).usage ?? null, null as number | null);

const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
function ago(t: number | null): string {
  if (!t) return '';
  const days = Math.floor((Date.now() - t) / 864e5);
  return days < 1 ? 'used today' : days === 1 ? 'used yesterday' : days < 30 ? `used ${days} days ago` : `used ${new Date(t).toLocaleDateString()}`;
}

const DARK = `--b: var(--pagewatt-bg, var(--pw-surface, #1c1c1b)); --t: var(--pagewatt-text, var(--pw-text, #f1f1ec)); --m: var(--pagewatt-muted, var(--pw-text-muted, #a4a49d));
  --l: var(--pagewatt-border, var(--pw-border, #3a3a36)); --k: var(--pagewatt-link, var(--pw-accent-text, #93c5fd)); --f: var(--pagewatt-focus, #60a5fa);
  --a: var(--pagewatt-accent, var(--pw-accent, #3b82f6)); --r: #f97066; --rb: #d92d20; --rs: color-mix(in srgb, #f97066 14%, transparent); color-scheme: dark;`;

const CSS = `
:host { all: initial; }
* { box-sizing: border-box; font-family: inherit; }
dialog { --b: var(--pagewatt-bg, var(--pw-surface, #fff)); --t: var(--pagewatt-text, var(--pw-text, #141413)); --m: var(--pagewatt-muted, var(--pw-text-muted, #6b6b66));
  --l: var(--pagewatt-border, var(--pw-border, #d6d6d1)); --k: var(--pagewatt-link, var(--pw-accent-text, #1d4ed8)); --f: var(--pagewatt-focus, #2563eb);
  --a: var(--pagewatt-accent, var(--pw-accent, #2563eb)); --o: var(--pagewatt-on-accent, var(--pw-on-accent, #fff)); --r: #b42318; --rb: #b42318; --rs: #fef3f2; color-scheme: light;
  width: min(880px, calc(100vw - 16px)); max-height: calc(100dvh - 16px); padding: 0; border: 1px solid var(--l); border-radius: var(--pagewatt-radius, 12px);
  background: var(--b); color: var(--t); font: 14px/1.45 var(--pagewatt-font, system-ui, -apple-system, "Segoe UI", sans-serif);
  box-shadow: 0 2px 4px rgba(0,0,0,.08), 0 16px 48px rgba(0,0,0,.25); -webkit-font-smoothing: antialiased; }
dialog[open] { display: flex; flex-direction: column; }
dialog.dark { ${DARK} }
dialog::backdrop { background: rgba(12,12,11,.5); }
header { display: flex; align-items: flex-start; gap: 12px; padding: 16px 18px 0; }
h2 { font-size: 17px; line-height: 1.3; margin: 0; flex: 1; overflow-wrap: anywhere; }
h3 { font-size: 14px; margin: 0; }
.lead, .usage { margin: 6px 18px 0; color: var(--m); font-size: 13px; }
a { color: var(--k); }
.body { overflow: auto; padding: 12px 18px; flex: 1; min-height: 0; }
.cols { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
@media (max-width: 640px) { .cols { grid-template-columns: 1fr; } }
section { border: 1px solid var(--l); border-radius: 8px; min-width: 0; }
.colhead { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 10px 12px; border-bottom: 1px solid var(--l);
  background: color-mix(in srgb, var(--t) 3%, var(--b)); border-radius: 8px 8px 0 0; }
.colhead h3 { flex: 1; }
.sum { color: var(--m); font-size: 12px; }
ul { list-style: none; margin: 0; padding: 0; }
li + li { border-top: 1px solid var(--l); }
li label { display: grid; grid-template-columns: auto 1fr; gap: 2px 10px; padding: 9px 12px; cursor: pointer; }
li label:hover { background: color-mix(in srgb, var(--t) 4%, var(--b)); }
li input { grid-row: span 2; margin-top: 3px; }
.name { font-weight: 600; overflow-wrap: anywhere; }
.meta { color: var(--m); font-size: 12px; }
.empty { padding: 12px; color: var(--m); font-size: 13px; }
input[type=checkbox] { width: 18px; height: 18px; accent-color: var(--a); margin: 0; flex: none; }
.pick { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer; }
.all { margin-bottom: 10px; font-weight: 600; }
footer { border-top: 1px solid var(--l); padding: 12px 18px 14px; }
.status { min-height: 0; margin: 0 0 8px; font-size: 13px; }
.status:empty { display: none; }
.confirm { background: var(--rs); border: 1px solid color-mix(in srgb, var(--r) 40%, transparent); border-radius: 8px; padding: 10px 12px; margin-bottom: 10px; }
.confirm p { margin: 0 0 6px; } .confirm ul { list-style: disc; padding-left: 18px; font-size: 13px; }
.row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.row .grow { flex: 1; }
button { font: inherit; font-size: 14px; font-weight: 500; min-height: 36px; border-radius: 6px; padding: 0 14px; cursor: pointer;
  border: 1px solid var(--l); background: color-mix(in srgb, var(--t) 4%, var(--b)); color: var(--t); }
button:hover { background: color-mix(in srgb, var(--t) 9%, var(--b)); }
button:disabled { opacity: .5; cursor: default; }
button.primary { background: var(--a); border-color: transparent; color: var(--o); font-weight: 600; }
button.danger { color: var(--r); border-color: color-mix(in srgb, var(--r) 45%, transparent); }
button.danger.solid { background: var(--rb); color: #fff; border-color: transparent; font-weight: 600; }
button.x { min-height: 32px; width: 32px; padding: 0; font-size: 18px; line-height: 1; }
button:focus-visible, input:focus-visible, a:focus-visible { outline: 2px solid var(--f); outline-offset: 2px; }
@media (pointer: coarse) { button { min-height: 44px; } button.x { width: 44px; min-height: 44px; } li label { padding: 11px 12px; } }
@media (max-width: 420px) { header { padding: 14px 14px 0; } .lead, .usage { margin-inline: 14px; } .body { padding: 10px 14px; } footer { padding: 10px 14px 12px; } .row button { flex: 1 1 auto; } }
`;

/** Opens the panel. Resolves when it closes. */
export async function openManager(opt: ManagerOptions = {}): Promise<void> {
  const host = document.createElement('pagewatt-manage');
  const root = host.attachShadow({ mode: 'closed' });
  const dialog = document.createElement('dialog');
  const style = document.createElement('style');
  style.textContent = CSS;
  const page = document.documentElement.dataset.theme; // PageWatt's apps: the theme switch's choice
  const theme = opt.theme && opt.theme !== 'auto' ? opt.theme : page === 'light' || page === 'dark' ? page
    : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  if (theme === 'dark') dialog.className = 'dark';
  dialog.setAttribute('aria-labelledby', 'pw-h');
  root.append(style, dialog);
  document.body.append(host);

  const site = opt.host ?? location.hostname;
  let all: Item[] = [];
  const selected = new Set<string>();
  let status = '';
  let confirming: 'selected' | 'everything' | null = null;

  const q = <T extends Element>(s: string) => dialog.querySelector<T>(s);
  const qa = <T extends Element>(s: string) => [...dialog.querySelectorAll<T>(s)];

  const row = (i: Item) => {
    const facts = [...i.meta, mb(i.bytes, i.approx), ago(i.lastUsed)].filter(Boolean).join(' · ');
    return `<li><label><input type="checkbox" value="${esc(i.id)}"${selected.has(i.id) ? ' checked' : ''}><span class="name">${esc(i.title)}</span><span class="meta">${esc(facts)}</span></label></li>`;
  };
  const column = (col: Item['col'], title: string, empty: string) => {
    const list = all.filter(i => i.col === col);
    const total = list.reduce((s, i) => s + (i.bytes ?? 0), 0);
    return `<section aria-labelledby="pw-${col}"><div class="colhead"><h3 id="pw-${col}">${title}</h3><span class="sum">${list.length ? esc(mb(total, list.some(i => i.approx || i.bytes === null))) : ''}</span>
      ${list.length ? `<label class="pick"><input type="checkbox" data-col="${col}"> Select all</label>` : ''}</div>
      <ul>${list.length ? list.map(row).join('') : `<li class="empty">${empty}</li>`}</ul></section>`;
  };

  async function refresh() {
    all = items(await scan(opt.own));
    for (const id of [...selected]) if (!all.some(i => i.id === id)) selected.delete(id);
    const used = await usage();
    const listed = all.reduce((s, i) => s + (i.bytes ?? 0), 0);
    dialog.innerHTML = `
      <header><h2 id="pw-h">PageWatt data on ${esc(site)}</h2><button class="x" data-close aria-label="Close">×</button></header>
      <p class="lead">Your browser keeps each website's data separately, so this lists only what PageWatt stored for ${esc(site)}. Models download again if a job needs them. <a href="https://pagewatt.com/docs/wipe/" target="_blank" rel="noopener">More</a></p>
      <p class="usage">${all.length ? `Listed here: ${esc(mb(listed, true))}.` : 'PageWatt has nothing stored on this site.'}${used !== null ? ` This site uses ${esc(mb(used))} of storage in this browser in all (its own data included).` : ''}</p>
      <div class="body">
        ${all.length ? '<label class="pick all"><input type="checkbox" data-all> Select everything</label>' : ''}
        <div class="cols">${column('models', 'Models', 'No downloaded models on this site.')}${column('jobs', 'Jobs', 'No job data on this site.')}</div>
      </div>
      <footer></footer>`;
    footer();
    sync();
  }

  function footer() {
    const f = q<HTMLElement>('footer')!;
    const p = plan(all, confirming === 'everything' ? all.map(i => i.id) : selected);
    const warns = all.filter(i => i.warn && (confirming === 'everything' || selected.has(i.id))).map(i => i.warn!);
    const box = confirming === 'selected'
      ? `<div class="confirm" role="group" aria-labelledby="pw-c"><p id="pw-c"><b>Delete ${p.count} item${p.count === 1 ? '' : 's'} (${esc(mb(p.bytes, p.approx))})?</b></p>${warns.length ? `<ul>${warns.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}</div>`
      : confirming === 'everything'
        ? `<div class="confirm" role="group" aria-labelledby="pw-c"><p id="pw-c"><b>Stop PageWatt and delete everything it stored on ${esc(site)}?</b></p><ul><li>Downloaded models, job data, your answer to the banner and the random contributor key.</li><li>Other websites keep their own copy until you delete it there.</li>${warns.map(w => `<li>${esc(w)}</li>`).join('')}</ul></div>`
        : '';
    f.innerHTML = `<p class="status" role="status" aria-live="polite">${esc(status)}</p>${box}<div class="row">${confirming
      ? `<button class="danger solid" data-yes>${confirming === 'everything' ? 'Delete everything' : 'Delete'}</button><button data-no>Cancel</button>`
      : `<button class="primary" data-del disabled>Delete selected</button><span class="grow"></span><button class="danger" data-everything>Delete everything</button><button data-close>Close</button>`}</div>`;
    if (confirming) q<HTMLButtonElement>('[data-no]')!.focus();
  }

  /** Checkbox states and the Delete button's label follow the selection. */
  function sync() {
    for (const box of qa<HTMLInputElement>('li input')) box.checked = selected.has(box.value);
    const set = (box: HTMLInputElement | null, ids: string[]) => {
      if (!box) return;
      const n = ids.filter(id => selected.has(id)).length;
      box.checked = n > 0 && n === ids.length;
      box.indeterminate = n > 0 && n < ids.length;
    };
    for (const col of ['models', 'jobs'] as const) set(q(`[data-col=${col}]`), all.filter(i => i.col === col).map(i => i.id));
    set(q('[data-all]'), all.map(i => i.id));
    const del = q<HTMLButtonElement>('[data-del]');
    if (del) {
      const p = plan(all, selected);
      del.disabled = p.count === 0;
      del.textContent = p.count ? `Delete selected (${p.count}, ${mb(p.bytes, p.approx)})` : 'Delete selected';
    }
  }

  async function run(which: 'selected' | 'everything') {
    for (const b of qa<HTMLButtonElement>('footer button')) b.disabled = true;
    const before = await usage();
    const p = plan(all, which === 'everything' ? all.map(i => i.id) : selected);
    await browserApply(p.parts);
    if (which === 'everything') await safe(async () => { await (opt.wipe ?? wipeAll)(); }, undefined);
    const after = await usage();
    const freed = before !== null && after !== null && before > after ? before - after : p.bytes;
    status = `Deleted ${p.count} item${p.count === 1 ? '' : 's'}. ${freed ? `About ${mb(freed)} freed.` : ''}`.trim();
    selected.clear();
    confirming = null;
    await refresh();
    q<HTMLElement>('[data-close]')?.focus();
  }

  dialog.addEventListener('change', e => {
    const t = e.target as HTMLInputElement;
    const ids = t.dataset.col ? all.filter(i => i.col === t.dataset.col).map(i => i.id) : t.hasAttribute('data-all') ? all.map(i => i.id) : [t.value];
    for (const id of ids) if (t.checked) selected.add(id); else selected.delete(id);
    if (confirming === 'selected') confirming = null;
    status = '';
    footer();
    sync();
  });
  dialog.addEventListener('click', e => {
    const b = (e.target as Element).closest('button');
    if (!b) return;
    if (b.hasAttribute('data-close')) dialog.close();
    else if (b.hasAttribute('data-del')) { confirming = 'selected'; status = ''; footer(); }
    else if (b.hasAttribute('data-everything')) { confirming = 'everything'; status = ''; footer(); }
    else if (b.hasAttribute('data-no')) { confirming = null; footer(); sync(); q<HTMLButtonElement>('[data-del]')?.focus(); }
    else if (b.hasAttribute('data-yes')) void run(confirming ?? 'selected');
  });

  await refresh();
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => { host.remove(); resolve(); }, { once: true }));
}
