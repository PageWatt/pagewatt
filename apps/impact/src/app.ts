// Contributor impact page. No account: this page knows a contributor by the random keys their
// browser made on each PageWatt site. The meter's "Impact" link brings a key here (in the URL
// fragment, never sent to a server log); the page keeps them in this site's local storage and
// sums their work. Private unless the contributor creates a public link.

import { initThemeSwitch } from '@pagewatt/design/theme';

initThemeSwitch();
const STORE = 'pagewatt:impact-keys';
const app = document.getElementById('app')!;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const num = (n: number) => n.toLocaleString('en-US');
const credits = (milli: number) => (milli / 1000).toLocaleString('en-US', { maximumFractionDigits: milli < 10_000 ? 2 : 0 });
const duration = (s: number) => (s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

interface Impact {
  tasks: number; credits: number; busySeconds: number; visits: number; days: number; since: string | null;
  byMode: Record<string, { tasks: number; credits: number }>;
  sites: Array<{ site: string; domain: string; tasks: number }>;
  daily: Array<{ day: string; tasks: number; credits: number }>;
  public: string | null;
}

function keys(): string[] {
  try { const k = JSON.parse(localStorage.getItem(STORE) ?? '[]'); return Array.isArray(k) ? k : []; } catch { return []; }
}
function saveKeys(k: string[]) { localStorage.setItem(STORE, JSON.stringify([...new Set(k)].slice(-20))); }

/** Takes a key from the meter's link (#k=…) and removes it from the address bar. */
function adoptKeyFromLink() {
  const k = new URLSearchParams(location.hash.slice(1)).get('k');
  if (k && /^[A-Za-z0-9_-]{16,128}$/.test(k)) saveKeys([...keys(), k]);
  if (location.hash) history.replaceState(null, '', location.pathname);
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
  return data as T;
}

const MODES: Array<[string, string]> = [
  ['own', 'For the sites you were reading'],
  ['exchange', 'For other sites (their credits went to the site you read)'],
  ['market', 'For buyers (paid to the site you read)'],
  ['platform', "For PageWatt's servers (the disclosed 1%)"]
];

function view(t: Impact, mine: boolean): string {
  const tile = (n: string, l: string) => `<div class="tile"><div class="n">${n}</div><div class="l">${l}</div></div>`;
  return `
    <div class="tiles">
      ${tile(num(t.tasks), 'AI tasks done')}
      ${tile(duration(t.busySeconds), 'computing power lent')}
      ${tile(num(t.visits), 'pages read without ads')}
      ${tile(credits(t.credits), 'credits earned')}
      ${tile(num(t.sites.length), `site${t.sites.length === 1 ? '' : 's'} helped`)}
    </div>
    <div class="card">
      <h2>Where the work went</h2>
      <div class="table-wrap"><table><tr><th>For</th><th class="num">Tasks</th><th class="num">Credits</th></tr>
        ${MODES.map(([m, label]) => `<tr><td>${label}</td><td class="num">${num(t.byMode[m]?.tasks ?? 0)}</td><td class="num">${credits(t.byMode[m]?.credits ?? 0)}</td></tr>`).join('')}
      </table></div>
      <p class="small muted">1 credit = 1 reference second, a standard unit of GPU work. ${mine ? 'Your credits are a record of what you gave: they are not money, and they can never be sold or transferred.' : ''}</p>
    </div>
    ${t.sites.length ? `<div class="card"><h2>Sites</h2><div class="table-wrap"><table><tr><th>Site</th><th class="num">Tasks</th></tr>
      ${t.sites.map(s => `<tr><td>${esc(s.domain)}</td><td class="num">${num(s.tasks)}</td></tr>`).join('')}</table></div></div>` : ''}
    ${t.daily.length ? `<div class="card"><h2>By day</h2><div class="table-wrap"><table><tr><th>Day</th><th class="num">Tasks</th><th class="num">Credits</th></tr>
      ${[...t.daily].reverse().slice(0, 14).map(d => `<tr><td>${esc(d.day)}</td><td class="num">${num(d.tasks)}</td><td class="num">${credits(d.credits)}</td></tr>`).join('')}</table></div></div>` : ''}`;
}

const LOGO = 'M10 0h100a10 10 0 0 1 10 10v108a10 10 0 0 1-10 10H10a10 10 0 0 1-10-10V10A10 10 0 0 1 10 0ZM6.5 24.5V118a3.5 3.5 0 0 0 3.5 3.5h100a3.5 3.5 0 0 0 3.5-3.5V24.5ZM9.9 12.6a4.1 4.1 0 1 0 8.2 0a4.1 4.1 0 1 0-8.2 0ZM22.3 12.6a4.1 4.1 0 1 0 8.2 0a4.1 4.1 0 1 0-8.2 0ZM34.8 12.6a4.1 4.1 0 1 0 8.2 0a4.1 4.1 0 1 0-8.2 0ZM73.9 33l-8 31.5h21.5l-40.8 48.7 8-31.6H33.2ZM64.3 51.8l-4.4 17.4h17.4L56.2 94.5l4.4-17.6H43.3Z';

/** The share card: a 1200×630 image drawn in the browser, downloadable as PNG. */
function drawCard(canvas: HTMLCanvasElement, t: Impact) {
  canvas.width = 1200; canvas.height = 630;
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#fbfbfa'; g.fillRect(0, 0, 1200, 630);
  g.fillStyle = '#2563eb'; g.fillRect(0, 0, 1200, 12);
  const font = (w: number, px: number) => `${w} ${px}px "Segoe UI Variable Display", "Segoe UI", system-ui, -apple-system, sans-serif`;
  // The PageWatt logo (brand/logo.svg, viewBox 120×128), 48 px tall, left of the name.
  g.save(); g.translate(70, 62); g.scale(48 / 128, 48 / 128);
  g.fillStyle = '#141413'; g.fill(new Path2D(LOGO), 'evenodd');
  g.restore();
  g.fillStyle = '#141413'; g.font = font(700, 40); g.fillText('PageWatt', 70 + 45 + 16, 100);
  g.fillStyle = '#6b6b66'; g.font = font(400, 28); g.fillText('I lend my browser instead of seeing ads.', 70, 150);
  const stats: Array<[string, string]> = [
    [num(t.tasks), 'AI tasks done'], [duration(t.busySeconds), 'computing power lent'],
    [num(t.visits), 'pages read without ads'], [num(t.sites.length), `site${t.sites.length === 1 ? '' : 's'} helped`]
  ];
  stats.forEach(([n, l], k) => {
    const x = 70 + (k % 2) * 540, y = 280 + Math.floor(k / 2) * 160;
    g.fillStyle = '#141413'; g.font = font(700, 72); g.fillText(n, x, y);
    g.fillStyle = '#6b6b66'; g.font = font(400, 28); g.fillText(l, x, y + 44);
  });
  g.fillStyle = '#6b6b66'; g.font = font(400, 24); g.fillText('readerpower for the web · pagewatt.com', 70, 590);
}

function shareCard(t: Impact, mine: boolean): string {
  const link = t.public ? `${location.origin}/p/${t.public}` : null;
  return `
    <div class="card">
      <h2>Share card</h2>
      <canvas class="card-preview" id="card"></canvas>
      <div class="row"><button id="download">Download image</button></div>
      ${mine ? `
        <h2 class="spaced">Public link</h2>
        ${link ? `<p>Anyone with this link sees the totals above (not your keys): <a href="${esc(link)}">${esc(link)}</a></p>
          <div class="row"><button id="copy">Copy link</button><button id="unshare" class="danger">Make private again</button></div>`
        : `<p class="muted small">This page is private: only this browser can see it. A public link shows the totals and sites above, never your keys.</p>
          <div class="row"><button id="share" class="primary">Create a public link</button></div>`}
        <div id="share-msg"></div>` : ''}
    </div>`;
}

function wireCard(t: Impact) {
  const canvas = document.getElementById('card') as HTMLCanvasElement;
  drawCard(canvas, t);
  document.getElementById('download')!.onclick = () => {
    const a = document.createElement('a');
    a.download = 'pagewatt-impact.png'; a.href = canvas.toDataURL('image/png'); a.click();
  };
}

async function mine() {
  const k = keys();
  if (!k.length) {
    app.innerHTML = `
      <h1>Your impact</h1>
      <div class="card">
        <p>This page shows what your lent computing power did. There's no account: on a site that uses PageWatt,
        click <b>Impact</b> in the small meter, and that site's work is added here.</p>
        <p class="muted small">Each site gives your browser its own random key. This page keeps those keys in this browser only.</p>
      </div>`;
    return;
  }
  const t = await call<Impact>('POST', '/impact', { keys: k });
  app.innerHTML = `
    <h1>Your impact</h1>
    <p class="muted">${t.since ? `Since ${esc(t.since)}, on ${num(t.days)} day${t.days === 1 ? '' : 's'}.` : 'Nothing recorded yet: work is counted as soon as your browser submits its first tasks.'}
      Counting ${k.length} site key${k.length === 1 ? '' : 's'} from this browser. Private unless you share it.</p>
    ${view(t, true)}
    ${shareCard(t, true)}
    <div class="card">
      <h2>This browser</h2>
      <p class="small muted">Open the meter's <b>Impact</b> link on each PageWatt site you read to add its work here.
      Forgetting removes the keys from this page only; the sites keep lending as you chose.</p>
      <button id="forget" class="danger">Forget this browser's keys</button>
    </div>`;
  wireCard(t);
  const msg = (h: string) => { document.getElementById('share-msg')!.innerHTML = h; };
  const share = document.getElementById('share');
  if (share) share.onclick = async () => {
    try { await call('POST', '/impact/share', { keys: k }); void mine(); } catch (e) { msg(`<div class="error">${esc((e as Error).message)}</div>`); }
  };
  const unshare = document.getElementById('unshare');
  if (unshare) unshare.onclick = async () => {
    try { await call('DELETE', '/impact/share', { keys: k }); void mine(); } catch (e) { msg(`<div class="error">${esc((e as Error).message)}</div>`); }
  };
  const copy = document.getElementById('copy');
  if (copy) copy.onclick = async () => { await navigator.clipboard.writeText(`${location.origin}/p/${t.public}`); msg('<div class="notice">Link copied.</div>'); };
  document.getElementById('forget')!.onclick = () => {
    if (!confirm('Forget the keys on this page? Your public link, if any, stays until you make it private.')) return;
    localStorage.removeItem(STORE); void mine();
  };
}

async function shared(id: string) {
  try {
    const t = await call<Impact>('GET', `/impact/public/${encodeURIComponent(id)}`);
    app.innerHTML = `
      <h1>A reader's impact</h1>
      <p class="muted">This reader lends a capped slice of their browser's computing power instead of seeing ads.
      It runs small AI jobs on public pages for the sites they read.</p>
      ${view(t, false)}
      ${shareCard(t, false)}
      <p class="small muted">PageWatt is opt-in only: nothing runs without the reader's choice, a meter shows the work, and it stops when the tab is hidden.</p>`;
    wireCard(t);
  } catch (e) {
    app.innerHTML = `<h1>Not found</h1><p class="muted">${esc((e as Error).message)}</p>`;
  }
}

adoptKeyFromLink();
const pub = location.pathname.match(/^\/p\/([A-Za-z0-9_-]+)$/)?.[1];
(pub ? shared(pub) : mine()).catch(e => { app.innerHTML = `<div class="error">${esc((e as Error).message)}</div>`; });
