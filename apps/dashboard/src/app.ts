// PageWatt dashboard: log in, add and verify a site, install the snippet, run jobs (Workload),
// API keys and webhooks; organizations, members and sharing (org.ts). Plain DOM, no framework.
// Everything acts on the current organization, chosen in the header's organization picker.

import { composerHtml, wireComposer, type Composer } from './prompt.ts';
import { buyPage, marketPage, orderPage, type Ui } from './buy.ts';
import { bannerCard, bindBanner } from './banner.ts';
import { pagedTable } from './table.ts';
import { billingPage } from './money.ts';
import { fleetPage } from './fleet.ts';
import { computersPage, connectPage, pendingConnect, rememberConnect } from './computers.ts';
import { overviewPage } from './overview.ts';
import { term } from './glossary.ts';
import { bindOrgPicker, confirmDialog, dialog, invitePage, orgPage, orgPicker, roleBadge, toast, type MeInfo } from './org.ts';
import { bindSell, earningsCard, sellCard, speedrunAction, speedrunForm, speedrunLine, type SiteMarket, type Speedrun } from './sell.ts';
import { securityPage, twoFactorLogin } from './security.ts';
import { initThemeSwitch } from '@pagewatt/design/theme';
import { MEASURED_LANGUAGES, WHISPER_LANGUAGES, qualityLabel, transcriptMetric, whisperLanguage } from '@pagewatt/spec';

const $app = document.getElementById('app')!;
const $who = document.getElementById('who')!;
const $org = document.getElementById('org-slot')!;

// ---- Chrome: theme switch, phone menu, current page in the navigation, tables that scroll ----

initThemeSwitch();
const $menu = document.getElementById('menu-toggle')!;
/** What each transcript download is (tooltips in the jobs table). */
const TRANSCRIPT_HELP: Record<string, string> = {
  text: 'Plain text, one block per audio file',
  marked: 'Words fewer than 60% of the voting readers agreed on are shown as [word?] (crowd-verified jobs)',
  srt: 'Subtitles (SRT), first audio file; word times are spread evenly within each 30-second piece',
  vtt: 'Subtitles (WebVTT) for an HTML video or audio track, first audio file',
  json: 'Every word with its confidence (share of the vote), alternatives and approximate times'
};

// ---- Left menu: on a computer the button shrinks it to icons (remembered in this browser); on a phone
// it opens as a drawer over the page. Hidden while signed out (login, public market page). ----
const $side = document.getElementById('side')!;
const ICON: Record<string, string> = {
  overview: '<path d="M4 13h6V4H4zM14 20h6v-9h-6zM14 4v4h6V4zM4 20h6v-3H4z"/>',
  sites: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/>',
  fleet: '<rect x="3" y="4" width="13" height="9" rx="1.5"/><path d="M7 16h5M9.5 13v3"/><rect x="17" y="8" width="4" height="12" rx="1"/>',
  computers: '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/><path d="M10 9.5l1.5 1.5 3-3"/>',
  buy: '<path d="M4 5h2l2 10h10l2-7H7.2"/><circle cx="9" cy="19" r="1.3"/><circle cx="17" cy="19" r="1.3"/>',
  sell: '<path d="M12 3v18M16.5 7.5c0-1.7-2-3-4.5-3s-4.5 1.3-4.5 3 2 2.6 4.5 3 4.5 1.3 4.5 3-2 3-4.5 3-4.5-1.3-4.5-3"/>',
  market: '<path d="M3 17l5-6 4 4 8-9"/><path d="M15 6h5v5"/>',
  billing: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M3 10h18M7 15h3"/>',
  org: '<circle cx="9" cy="8" r="3"/><path d="M3.5 19c.6-3 2.8-5 5.5-5s4.9 2 5.5 5"/><circle cx="17" cy="9" r="2.3"/><path d="M15.5 14.3c2.3.2 4 1.9 4.5 4.7"/>',
  security: '<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/>'
};
const NAV: Array<[string, Array<[string, string, string]>]> = [
  ['', [['/', 'overview', 'Overview']]],
  ['Run work', [['/sites', 'sites', 'Sites'], ['/fleet', 'fleet', 'Private fleet'], ['/computers', 'computers', 'Computers']]],
  ['Transact', [['/buy', 'buy', 'Buy compute'], ['/sell-capacity', 'sell', 'Sell capacity'], ['/market', 'market', 'Market']]],
  ['Account', [['/billing', 'billing', 'Billing'], ['/org', 'org', 'Organization'], ['/security', 'security', 'Your account']]]
];
$side.innerHTML = NAV.map(([group, items]) => `${group ? `<h6>${group}</h6>` : ''}${items.map(([href, icon, label]) =>
  `<a href="${href}" data-nav title="${label}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICON[icon]}</svg><span>${label}</span></a>`).join('')}`).join('')
  + '<div class="side-foot" id="side-foot"></div>';
const narrow = matchMedia('(max-width: 860px)');
const rail = () => document.body.hasAttribute('data-rail');
function syncToggle() {
  const open = narrow.matches ? document.body.hasAttribute('data-drawer') : !rail();
  $menu.setAttribute('aria-expanded', String(open));
}
/** Phones: opens or closes the drawer. */
function setMenu(open: boolean) {
  document.body.toggleAttribute('data-drawer', open && narrow.matches);
  syncToggle();
}
try { if (localStorage.getItem('pw-side') === 'rail') document.body.setAttribute('data-rail', ''); } catch { /* storage off */ }
$menu.addEventListener('click', () => {
  if (narrow.matches) return setMenu(!document.body.hasAttribute('data-drawer'));
  document.body.toggleAttribute('data-rail', !rail());
  try { localStorage.setItem('pw-side', rail() ? 'rail' : 'full'); } catch { /* storage off */ }
  syncToggle();
});
document.getElementById('side-scrim')!.addEventListener('click', () => setMenu(false));
narrow.addEventListener('change', () => setMenu(false));
document.addEventListener('keydown', e => { if (e.key === 'Escape' && document.body.hasAttribute('data-drawer')) { setMenu(false); $menu.focus(); } });
syncToggle();
/** The left menu only shows to signed-in members. */
const showSide = (on: boolean) => document.body.toggleAttribute('data-signed-out', !on);

/** Marks the navigation link of the section being shown. */
function markNav(path: string) {
  const section = path === '/' ? '/' : '/' + (path.split('/')[1] ?? '');
  $side.querySelectorAll<HTMLAnchorElement>('a').forEach(a => {
    if (a.getAttribute('href') === section) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
}

// Every table sits in a .table-wrap, so on a phone it scrolls sideways inside its card instead of
// widening the page. Pages render tables as plain HTML; this wraps any that aren't yet.
new MutationObserver(() => {
  $app.querySelectorAll('table').forEach(t => {
    if (t.parentElement?.classList.contains('table-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    t.replaceWith(wrap);
    wrap.append(t);
  });
}).observe($app, { childList: true, subtree: true });

// ---- Helpers ----

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, {
    method, credentials: 'same-origin',
    headers: { 'x-pagewatt': 'dashboard', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, (data as any).error ?? ((data as any).errors ?? []).join('; ') ?? `Error ${r.status}`);
  return data as T;
}

function go(path: string) { history.pushState(null, '', path); void route(); }
document.addEventListener('click', e => {
  const a = (e.target as Element).closest('a[data-nav]') as HTMLAnchorElement | null;
  if (a) { e.preventDefault(); go(a.getAttribute('href')!); }
});
window.addEventListener('popstate', () => void route());

let poll: ReturnType<typeof setTimeout> | undefined;
const when = (d: number | null | undefined) => (d ? new Date(d).toLocaleString() : '—');
async function copy(text: string, btn: HTMLButtonElement) {
  await navigator.clipboard.writeText(text);
  const t = btn.textContent; btn.textContent = 'Copied'; setTimeout(() => (btn.textContent = t), 1500);
}

const ui = (): Ui => ({ app: $app, api, esc, when, go });

/** The signed-in part of the top bar: organization picker, admin shortcut, email, log out. */
function accountBar(me: MeInfo) {
  // Platform admins only (the platform says so): a shortcut, not a permission. The console keeps its own Access login.
  $who.innerHTML = `${me.platformAdmin ? '<a href="https://admin.pagewatt.com" class="admin-link" title="PageWatt admin console (Cloudflare Access login)">Admin console</a> ' : ''}<a href="/security" data-nav class="who-email" title="${esc(me.email)}: your account">${esc(me.name || me.email)}</a> <button id="logout">Log out</button>`;
  document.getElementById('logout')!.onclick = async () => { await api('POST', '/auth/logout'); go('/login'); };
  $org.innerHTML = orgPicker(ui(), me);
  bindOrgPicker(ui(), me);
  // On phones the top bar hides the admin shortcut and Log out: the drawer keeps them.
  const foot = document.getElementById('side-foot')!;
  foot.innerHTML = `${me.platformAdmin ? '<a href="https://admin.pagewatt.com" class="side-admin">Admin console ↗</a>' : ''}<button type="button" class="side-logout">Log out</button>`;
  foot.querySelector('button')!.onclick = async () => { await api('POST', '/auth/logout'); go('/login'); };
  showSide(true);
}

// ---- Routes ----

async function route() {
  clearTimeout(poll);
  const path = location.pathname;
  setMenu(false);
  markNav(path);
  try {
    if (path === '/login') { lastMe = null; $org.innerHTML = ''; showSide(false); return await loginPage(); }
    const me = lastMe = await api<MeInfo>('GET', '/me').catch(e => { if (e instanceof ApiError && e.status === 401) return null; throw e; });
    // The market page is public: signed out it has no account bar; signed in, the same bar as every other page.
    if (path === '/market') {
      if (me && !me.restricted) accountBar(me); else { $who.textContent = ''; $org.innerHTML = ''; showSide(false); }
      return await marketPage(ui(), !!me && !me.restricted);
    }
    if (!me) {
      if (path === '/computers/connect') rememberConnect(); // back to it after the login
      // An invitation link opened before logging in: come back to it after the login.
      const token = new URLSearchParams(location.hash.slice(1)).get('token');
      if (path === '/invite' && token) sessionStorage.setItem('pw_invite', token);
      return go('/login');
    }
    if (path !== '/invite' && sessionStorage.getItem('pw_invite')) return go('/invite');
    if (path !== '/computers/connect' && pendingConnect() && !me.restricted) return go('/computers/connect');
    accountBar(me);
    if (location.hash === '#restored') { history.replaceState(null, '', path); toast('Welcome back: your account was restored.'); }
    // An organization requires 2FA (or an owner reset it): only Account security until it is set up.
    if (me.restricted === 'enroll' && path !== '/security') return go('/security');
    if (path === '/security') return await securityPage(ui(), me);
    if (path === '/invite') return await invitePage(ui());
    const org = path.match(/^\/org(?:\/([a-z-]+))?$/);
    if (org) return await orgPage(ui(), org[1] ?? 'members');
    if (path === '/buy') return await buyPage(ui());
    if (path === '/billing') return await billingPage(ui());
    if (path === '/fleet') return await fleetPage(ui(), me, 'fleet');
    if (path === '/computers') return await computersPage(ui());
    if (path === '/computers/connect') return await connectPage(ui(), me);
    if (path === '/sell-capacity') return await fleetPage(ui(), me, 'provider');
    const o = path.match(/^\/buy\/orders\/([0-9a-f-]{36})$/);
    if (o) return await orderPage(ui(), o[1]!);
    const m = path.match(/^\/sites\/([a-z0-9-]+)$/);
    if (m) return await sitePage(m[1]!);
    if (path === '/sites') return homePage(me);
    return await overviewPage(ui(), me.name);
  } catch (e) {
    $app.innerHTML = `<div class="error">${esc((e as Error).message)}</div>`;
  } finally { graceBanner(); }
}

/** "Set up 2FA before <date>" on every page while an organization's grace period runs. */
let lastMe: MeInfo | null = null;
function graceBanner() {
  const me = lastMe;
  document.getElementById('grace')?.remove();
  if (!me || me.twoFactor || !me.graceUntil || me.restricted || location.pathname === '/security') return;
  const b = document.createElement('div');
  b.id = 'grace'; b.className = 'notice';
  b.innerHTML = `${esc(me.org.name)} requires two-factor authentication. <a href="/security" data-nav>Set it up</a> before ${esc(new Date(me.graceUntil).toLocaleDateString())}. After that date, the dashboard is locked until it is set up.`;
  $app.prepend(b);
}

async function loginPage() {
  $who.textContent = '';
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get('token')) {
    $app.innerHTML = '<div class="card login"><p>Logging you in…</p></div>';
    try {
      const r = await api('POST', '/auth/email/verify', { token: hash.get('token') });
      if (r.twoFactor) { history.replaceState(null, '', '/login#2fa'); return await twoFactorLogin(ui(), () => void route()); }
      history.replaceState(null, '', r.restored ? '/#restored' : '/');
      return void route();
    } catch (e) {
      history.replaceState(null, '', '/login#error=' + encodeURIComponent((e as Error).message));
    }
  }
  if (hash.has('2fa')) return await twoFactorLogin(ui(), () => void route());
  const error = new URLSearchParams(location.hash.slice(1)).get('error');
  const p = await api<{ email: boolean; github: boolean; google: boolean }>('GET', '/auth/providers');
  $app.innerHTML = `
    <div class="card login">
      <h1>Log in to PageWatt</h1>
      <p class="muted">The dashboard is used to add sites, create jobs, buy or sell computing capacity and manage an organization.</p>
      ${error ? `<div class="error">${esc(error)}</div>` : ''}
      ${p.email ? `<form class="row" id="email-form"><input type="email" name="email" placeholder="you@example.com" required autocomplete="email">
        <button class="primary">Email me a login link</button></form><div id="email-msg"></div>` : ''}
      ${p.email && (p.github || p.google) ? '<div class="or">or</div>' : ''}
      <div class="providers">
        ${p.github ? '<a class="button" href="/api/auth/github/start">Continue with GitHub</a>' : ''}
        ${p.google ? '<a class="button" href="/api/auth/google/start">Continue with Google</a>' : ''}
      </div>
      ${!p.email && !p.github && !p.google ? '<div class="error">No login method is set up yet.</div>' : ''}
      <p class="small muted">By logging in, you accept the <a href="https://pagewatt.com/terms/" target="_blank" rel="noopener">terms of use</a>. The email address identifies the account, as described in the <a href="https://pagewatt.com/privacy/" target="_blank" rel="noopener">privacy policy</a>. No password or tracking is used.</p>
    </div>`;
  const form = document.getElementById('email-form') as HTMLFormElement | null;
  if (form) form.onsubmit = async e => {
    e.preventDefault();
    const msg = document.getElementById('email-msg')!;
    const btn = form.querySelector('button')!;
    btn.disabled = true;
    try {
      const r = await api<{ sent: boolean; devLink?: string }>('POST', '/auth/email', { email: (form.elements.namedItem('email') as HTMLInputElement).value });
      msg.innerHTML = r.sent
        ? '<div class="notice">A login link was sent to your email address. It can be used once and expires after 15 minutes.</div>'
        : `<div class="notice">Development mode, no email sent: <a href="${esc(r.devLink)}">open the login link</a>.</div>`;
    } catch (err) {
      msg.innerHTML = `<div class="error">${esc((err as Error).message)}</div>`;
    } finally { btn.disabled = false; }
  };
}

function homePage(me: MeInfo) {
  const canAdd = me.permissions.includes('sites.add');
  $app.innerHTML = `
    <h1>Sites <span class="small muted">${esc(me.org.personal ? 'Personal' : me.org.name)}</span></h1>
    <div class="card">
      ${me.sites.length ? `<div class="table-wrap"><table><tr><th>Site</th><th>Status</th><th>Access</th><th></th></tr>
        ${me.sites.map(s => `<tr><td><b>${esc(s.domain)}</b><div class="small muted">id ${esc(s.id)}</div></td>
          <td>${s.verified ? '<span class="badge ok">verified</span>' : '<span class="badge warn">not verified yet</span>'}</td>
          <td>${s.shared ? `<span class="badge">shared by ${esc(s.shared.from)}</span> ${roleBadge(s.shared.role)}` : roleBadge(me.org.role)}</td>
          <td><a href="/sites/${esc(s.id)}" data-nav>Open</a></td></tr>`).join('')}</table></div>`
        : `<p class="muted">No site yet.${canAdd ? ' Add the first one below.' : ''}</p>`}
    </div>
    ${canAdd ? `<div class="card">
      <h2>Add a site</h2>
      <p class="muted small">The domain whose public pages your readers will process, e.g. <code>example.com</code> or <code>blog.example.com</code>.</p>
      <form class="row" id="add"><input type="text" name="domain" placeholder="example.com" required><button class="primary">Add site</button></form>
      <div id="add-msg"></div>
    </div>` : ''}`;
  const form = document.getElementById('add') as HTMLFormElement | null;
  if (form) form.onsubmit = async e => {
    e.preventDefault();
    try {
      const s = await api('POST', '/me/sites', { domain: (form.elements.namedItem('domain') as HTMLInputElement).value });
      go(`/sites/${s.id}`);
    } catch (err) { document.getElementById('add-msg')!.innerHTML = `<div class="error">${esc((err as Error).message)}</div>`; }
  };
}

// ---- Site ----

async function sitePage(id: string) {
  const site = await api('GET', `/me/sites/${id}`);
  const jobs = site.verified ? (await api<{ jobs: any[] }>('GET', `/sites/${id}/jobs`)).jobs : [];
  const [cap, mk] = site.verified ? await Promise.all([
    api('GET', `/me/sites/${id}/capacity`).catch(() => null),
    api<SiteMarket>('GET', `/me/sites/${id}/market`).catch(() => null)
  ]) : [null, null];
  const runs = new Map<string, Speedrun>((mk?.speedruns ?? []).map(s => [s.job, s]));
  // What the member's role (and, for a shared site, the share's role) allows here; the platform checks again.
  const may = (a: string) => (site.permissions as string[]).includes(a);
  const shares = may('site.manage') && !site.shared ? (await api('GET', `/me/sites/${id}/shares`).catch(() => ({ shares: [] }))).shares as any[] : [];
  const searchJob = jobs.find(j => j.name === 'search-index' && (j.state === 'done' || j.state === 'active'));

  $app.innerHTML = `
    <p class="small"><a href="/sites" data-nav>← Your sites</a></p>
    <h1>${esc(site.domain)} ${site.verified ? '<span class="badge ok">verified</span>' : '<span class="badge warn">not verified yet</span>'}</h1>
    ${site.shared ? `<div class="notice small">Shared with your organization by <b>${esc(site.shared.from)}</b> with the ${roleBadge(site.shared.role)} role.
      Its owners keep the domain, its verification and its billing.</div>` : ''}
    ${site.verified ? '' : may('site.manage') ? verifyCard(site) : '<div class="card"><p class="muted">An owner or admin must verify this domain first.</p></div>'}
    ${site.verified ? `
    <div class="card">
      <h2>1. Install</h2>
      <p class="muted small">Add this line to every page, before <code>&lt;/head&gt;</code>. Visitors see a consent banner;
      nothing runs unless they say yes. It shows only when there is work for your site.</p>
      <pre id="snippet">${esc(site.snippet)}</pre><button id="copy-snippet">Copy</button>
      <p class="muted small">To match your site's look, or to offer "lend compute instead of ads", use the Banner card below, which provides a customized snippet.</p>
    </div>
    ${bannerCard()}
    <div class="card${may('jobs.manage') ? '' : ' ro'}">
      <h2>2. Workload</h2>
      <div id="jobs">${jobsTable(id, jobs, runs)}</div>
      <div id="speedrun" class="speedrun-box"></div>
      <div class="work-choices" role="group" aria-label="Start a new job">
        <button type="button" data-work="index" aria-pressed="true">Search index</button>
        <button type="button" data-work="audio" aria-pressed="false">Transcribe audio</button>
        ${may('jobs.manage') ? '<button type="button" data-work="prompt" aria-pressed="false">Run a prompt</button>' : ''}
        <button type="button" data-work="images" aria-pressed="false">Alt text, OCR and image search</button>
      </div>
      <div class="work-panel" data-panel="index">
      <form class="row" id="new-index">
        <input type="url" name="sitemap" value="https://${esc(site.domain)}/sitemap.xml" required>
        <button class="primary">Build a search index from this sitemap</button>
      </form>
      <p class="small muted">PageWatt reads your public pages from the sitemap (up to 1,000 pages, only on ${esc(site.domain)}),
      cuts their text into passages, and your consenting readers turn them into a search index.</p>
      </div>
      <div class="work-panel" data-panel="audio" hidden><h3>Transcribe audio <span class="muted small">(podcasts, talks, readings)</span></h3>
        <form id="new-transcribe" style="margin-top:8px">
          <fieldset class="row" style="border:0;padding:0;margin:0"><legend class="small">Where are the episodes?</legend>
            <label><input type="radio" name="from" value="feed" checked> My podcast feed (RSS) on ${esc(site.domain)}</label>
            <label><input type="radio" name="from" value="files"> A list of MP3 files</label></fieldset>
          <div data-from="feed">
            <p class="small muted">Your feed lists each episode's audio file. The audio may be hosted anywhere public (your podcast host or a CDN):
            the feed, on your verified domain, proves the episodes are yours. Newest episodes first, up to the number you choose.</p>
            <div class="row"><input type="url" name="feed" placeholder="https://${esc(site.domain)}/feed.xml" style="flex:1">
              <label>Episodes <input type="number" name="max" min="1" max="200" value="20" style="width:5em"></label></div>
          </div>
          <div data-from="files" hidden>
          <p class="small muted">One MP3 per line, on ${esc(site.domain)}. Optionally add the page it's published on after a space.
          Long files are cut into 30-second pieces; each reader downloads only the pieces they transcribe.</p>
          <textarea name="files" rows="4" class="mono" placeholder="https://${esc(site.domain)}/audio/episode-1.mp3 https://${esc(site.domain)}/episode-1"></textarea>
          </div>
          <div class="row">
            <label>Language <select name="language">${languageOptions()}</select></label>
            <label data-other-language hidden>Code <input name="language-code" list="whisper-languages" placeholder="e.g. pl, nl, sv" size="6" autocomplete="off"></label>
            <datalist id="whisper-languages">${Object.entries(WHISPER_LANGUAGES).map(([c, n]) => `<option value="${c}">${esc(n)}</option>`).join('')}</datalist>
            <label>Quality <select name="quality"><option value="draft">Draft: one reader per piece</option><option value="crowd">Crowd-verified: 3 readers vote (3× the work)</option></select></label>
            <button class="primary">Transcribe</button>
          </div>
          <p class="small muted">Measured error rate on read speech in brackets (words wrong; characters for Chinese and Japanese). <b>Other language</b>: any language
          Whisper supports, by its code; it runs on your own readers, quality not measured yet.</p>
          <p class="small muted"><b>Crowd-verified</b> sends each piece to three readers, on the best models their devices can load, and keeps the words most of them heard:
          fewer errors on hard audio, a confidence for every word, a bad result outvoted. Measured error rates per tier: <a href="https://pagewatt.com/docs/transcription/" target="_blank" rel="noopener">Transcription guide</a>.</p>
        </form>
      </div>
      ${may('jobs.manage') ? `<div class="work-panel" data-panel="prompt" id="prompt-box" hidden><h3>Run a prompt over your pages <span class="muted small">(summaries, FAQ, labels, fields, tags, translation drafts, or your own instruction)</span></h3>
        <form id="new-prompt" style="margin-top:8px">
          ${composerHtml(esc, 'site-prompt', { canSave: true, watch: true })}
          <div class="row"><input type="url" name="sitemap" value="https://${esc(site.domain)}/sitemap.xml" required><button class="primary">Start the prompt job</button></div>
          <p class="small muted">One task per page (long pages are cut into pieces). Results download as JSONL from the job.
          A small model runs in readers' browsers: good for drafts and bulk labelling, check before publishing.</p>
        </form>
      </div>` : ''}
      <p class="small muted">To process new and changed pages automatically in a search index as well, tick "keep it running" in a prompt job, or use the API (<code>watchHours</code>), to process new and changed pages automatically.</p>
      <div class="work-panel" data-panel="images" hidden><h3>Alt text, OCR and image search <span class="muted small">(public images on your pages)</span></h3>
        <form id="new-images" style="margin-top:8px">
          <p class="small muted">PageWatt reads your sitemap's pages for images (https, up to 50 per page, 5,000 per job) and your consenting
          readers' browsers describe them. Each browser downloads the images itself, so images on another host must allow
          cross-origin reads (CORS); the others are listed as skipped. Results are drafts: review them before publishing.</p>
          <div class="row">
            <label>Job <select name="preset">
              <option value="alt-text">Alt text, short (one line per image)</option>
              <option value="alt-text-detailed">Alt text, detailed (a paragraph, for long descriptions)</option>
              <option value="ocr">OCR (text of scanned pages and images of text)</option>
              <option value="image-embed">Image embeddings (visual search, similar images)</option>
            </select></label>
            <label><input type="checkbox" name="missing" checked> Only images with no alt attribute</label>
          </div>
          <p class="small muted">The Florence-2 model is a 219 MB download per reader (alt text and OCR share it); CLIP is 92 MB.
          An empty alt attribute (alt="") marks a decorative image, so these images are skipped when the box is checked.</p>
          <input type="url" name="sitemap" value="https://${esc(site.domain)}/sitemap.xml" required>
          <button class="primary">Describe the images</button>
        </form>
      </div>
      <div id="job-msg"></div>
    </div>
    ${cap ? `<div class="${may('site.manage') ? '' : 'ro'}">${capacityCard(cap, id)}</div>` : ''}
    ${mk ? (may('site.manage') ? sellCard(ui(), mk) : '') + earningsCard(ui(), mk) : ''}
    <div class="card">
      <h2>3. Search box</h2>
      ${searchJob ? `<p class="muted small">Add this code at the place where the search box should appear:</p>
        <pre id="widget">${esc(`<script src="https://cdn.pagewatt.com/search.js" defer></script>\n<pagewatt-search site="${id}" job="latest"></pagewatt-search>`)}</pre>
        <p class="small muted"><code>job="latest"</code> selects the most recent finished search index, so your pages do not have to be changed when a new index is created.</p>
        <button id="copy-widget">Copy</button>`
        : '<p class="muted small">Available once a search index job has started.</p>'}
    </div>
    <div class="card">
      <h2>API keys</h2>
      <p class="muted small">For scripts and CI: <code>Authorization: Bearer pw_…</code> on <code>https://api.pagewatt.com/v1/sites/${esc(id)}/jobs</code>.</p>
      ${site.apiKeys.length ? `<div class="table-wrap"><table><tr><th>Label</th><th>Key</th><th>Access</th><th>Created</th><th>Last used</th><th></th></tr>
        ${site.apiKeys.map((k: any) => `<tr><td>${esc(k.label)}${k.created_by_email ? `<div class="small muted">by ${esc(k.created_by_email)}</div>` : ''}</td><td><code>${esc(k.prefix)}…</code></td>
        <td>${k.role === 'read' ? '<span class="role role-viewer">Read</span>' : '<span class="role role-developer">Jobs</span>'}</td><td>${when(k.created)}</td><td>${when(k.last_used)}</td>
        <td>${may('keys.manage') ? `<button class="danger" data-revoke="${esc(k.prefix)}">Revoke</button>` : ''}</td></tr>`).join('')}</table></div>` : ''}
      ${may('keys.manage') ? `<form class="row" id="new-key"><input type="text" name="label" placeholder="Label, e.g. deploy script" maxlength="60">
        <select name="role" aria-label="Access"><option value="jobs">Jobs: list, create and control jobs</option><option value="read">Read: list jobs and results only</option></select>
        <button>Create API key</button></form>` : ''}
      <div id="key-msg"></div>
    </div>
    ${shares.length || (may('site.manage') && !site.shared) ? sharingCard(site, shares) : ''}
    <div class="card">
      <h2>Webhook</h2>
      <p class="muted small">We POST <code>{"event":"job.done", …}</code> when a job finishes, signed with
      <code>PageWatt-Signature: t=…,v1=HMAC-SHA256(secret, "t.body")</code>.</p>
      ${site.webhook.url ? `<p>Sending to <code>${esc(site.webhook.url)}</code> <button id="hook-test">Send a test</button> <button class="danger" id="hook-del">Remove</button></p>` : ''}
      ${may('jobs.manage') ? `<form class="row" id="hook"><input type="url" name="url" placeholder="https://example.com/hooks/pagewatt" required><button>${site.webhook.url ? 'Replace' : 'Set webhook'}</button></form>` : ''}
      <div id="hook-msg"></div>
    </div>` : ''}
    ${may('site.manage') ? `<div class="card">
      <h2>Ask every reader again</h2>
      <p class="muted small">Forgets every reader's answer to the banner, whether they agreed to lend or chose No thanks or Stop, so that each reader sees the banner again as on a first visit. Use it after a wrong setting or a change that readers should hear about. Readers who agreed stop lending until they agree again. Readers who refused see the banner again within a day.</p>
      <button id="consent-reset">Ask every reader again</button> <span class="small muted" id="consent-reset-msg"></span>
    </div>` : ''}
    ${site.shared ? '' : may('site.manage') ? `<div class="card">
      <h2>Remove this site</h2>
      <p class="muted small">Deletes the site, its API keys, its shares and verification. Readers' browsers stop getting work for it.</p>
      <button class="danger" id="remove">Remove ${esc(site.domain)}</button>
    </div>` : ''}`;

  const on = (sel: string, ev: string, fn: (e: Event) => void) => { const el = document.querySelector(sel); if (el) el.addEventListener(ev, fn); };
  const msg = (where: string, html: string) => { document.getElementById(where)!.innerHTML = html; };
  const err = (where: string) => (e: unknown) => msg(where, `<div class="error">${esc((e as Error).message)}</div>`);

  on('#verify', 'click', async e => {
    const b = e.target as HTMLButtonElement; b.disabled = true;
    try {
      const r = await api('POST', `/me/sites/${id}/verify`);
      if (r.verified) return void route();
      msg('verify-msg', `<div class="notice">${esc(r.detail)}</div>`);
    } catch (x) { err('verify-msg')(x); } finally { b.disabled = false; }
  });
  on('#copy-snippet', 'click', e => void copy(site.snippet, e.target as HTMLButtonElement));
  bindBanner(id, site.snippet, copy);
  on('#copy-widget', 'click', e => void copy(document.getElementById('widget')!.textContent!, e.target as HTMLButtonElement));
  on('#new-index', 'submit', async e => {
    e.preventDefault();
    const f = e.target as HTMLFormElement;
    try { await api('POST', `/sites/${id}/jobs/from-sitemap`, { sitemap: (f.elements.namedItem('sitemap') as HTMLInputElement).value }); void route(); }
    catch (x) { err('job-msg')(x); }
  });
  let composer: Composer | null = null;
  const wirePrompt = async () => { if (!composer) composer = await wireComposer({ api, esc }, 'site-prompt').catch(x => { err('job-msg')(x); return null; }); };
  on('#new-prompt', 'submit', async e => {
    e.preventDefault();
    if (!composer) return;
    const f = e.target as HTMLFormElement;
    const watch = (f.querySelector('[name="watch"]') as HTMLInputElement).checked;
    const hours = Number((f.querySelector('[name="hours"]') as HTMLInputElement).value);
    try {
      await api('POST', `/sites/${id}/jobs/prompt`, { draft: composer.draft(), sitemap: (f.elements.namedItem('sitemap') as HTMLInputElement).value, ...(watch ? { watchHours: hours } : {}) });
      void route();
    } catch (x) { err('job-msg')(x); }
  });
  // Workload: one button per kind of job; each shows its own form.
  document.querySelectorAll<HTMLButtonElement>('[data-work]').forEach(w => w.onclick = () => {
    document.querySelectorAll<HTMLButtonElement>('[data-work]').forEach(x => x.setAttribute('aria-pressed', String(x === w)));
    document.querySelectorAll<HTMLElement>('[data-panel]').forEach(p => { p.hidden = p.dataset.panel !== w.dataset.work; });
    if (w.dataset.work === 'prompt') void wirePrompt();
  });
  const langSelect = document.querySelector<HTMLSelectElement>('#new-transcribe select[name="language"]');
  if (langSelect) langSelect.onchange = () => { document.querySelector<HTMLElement>('#new-transcribe [data-other-language]')!.hidden = langSelect.value !== 'other'; };
  document.querySelectorAll<HTMLInputElement>('#new-transcribe input[name="from"]').forEach(r => r.onchange = () => {
    document.querySelectorAll<HTMLElement>('#new-transcribe [data-from]').forEach(d => { d.hidden = d.dataset.from !== r.value; });
  });
  on('#new-transcribe', 'submit', async e => {
    e.preventDefault();
    const f = e.target as HTMLFormElement;
    const fromFeed = (f.querySelector('input[name="from"]:checked') as HTMLInputElement).value === 'feed';
    const feed = (f.elements.namedItem('feed') as HTMLInputElement).value.trim();
    const files = (f.elements.namedItem('files') as HTMLTextAreaElement).value.split('\n').map(l => l.trim()).filter(Boolean)
      .map(l => { const [audio, page] = l.split(/\s+/); return { audio, page }; });
    if (fromFeed ? !feed : !files.length) return msg('job-msg', `<div class="error">${fromFeed ? 'Give the address of your podcast feed.' : 'Give at least one MP3 address.'}</div>`);
    const picked = (f.elements.namedItem('language') as HTMLSelectElement).value;
    const language = picked === 'other' ? whisperLanguage((f.elements.namedItem('language-code') as HTMLInputElement).value) : picked;
    if (!language) return msg('job-msg', '<div class="error">Give a language code Whisper supports, such as pl, nl or sv.</div>');
    const quality = (f.elements.namedItem('quality') as HTMLSelectElement).value;
    const b = f.querySelector('button.primary') as HTMLButtonElement; b.disabled = true; b.textContent = fromFeed ? 'Reading the feed…' : 'Reading the files…';
    const source = fromFeed ? { feed, max: Number((f.elements.namedItem('max') as HTMLInputElement).value) || 20 } : { files };
    try { await api('POST', `/sites/${id}/jobs/transcribe`, { language, quality, ...source }); void route(); }
    catch (x) { err('job-msg')(x); b.disabled = false; b.textContent = 'Transcribe'; }
  });
  on('#new-images', 'submit', async e => {
    e.preventDefault();
    const f = e.target as HTMLFormElement;
    const field = (n: string) => f.elements.namedItem(n) as HTMLInputElement;
    const b = f.querySelector('button')!; b.disabled = true; b.textContent = 'Reading your pages…';
    try { await api('POST', `/sites/${id}/jobs/images`, { preset: (f.elements.namedItem('preset') as HTMLSelectElement).value, sitemap: field('sitemap').value, onlyMissingAlt: field('missing').checked }); void route(); }
    catch (x) { err('job-msg')(x); b.disabled = false; b.textContent = 'Describe the images'; }
  });
  on('#jobs', 'click', async e => {
    const b = (e.target as Element).closest('button[data-act]') as HTMLButtonElement | null;
    if (!b) return;
    const job = jobs.find(j => j.id === b.dataset.job);
    if (b.dataset.act === 'speedrun' && mk && job) return void speedrunForm(ui(), document.getElementById('speedrun')!, id, job, mk, () => void route()).catch(err('job-msg'));
    if (b.dataset.act === 'speedrun-cancel') {
      if (!confirm('Stop the speed-up bid? Accepted work remains to be paid, and nothing more is spent.')) return;
      try { await api('DELETE', `/me/sites/${id}/jobs/${b.dataset.job}/speedrun`); void route(); } catch (x) { err('job-msg')(x); }
      return;
    }
    const open = runs.get(b.dataset.job ?? '')?.state === 'open';
    if (b.dataset.act === 'delete') {
      const ok = await dialog({ title: `Delete ${job?.name ?? 'this job'}?`, confirm: 'Delete job', danger: true, esc,
        body: '<p>The job and all its results are erased. This cannot be undone. Results that are still needed should be downloaded first.</p>' });
      if (!ok) return;
      try { await api('DELETE', `/sites/${id}/jobs/${b.dataset.job}`); toast('Job deleted.'); void route(); } catch (x) { err('job-msg')(x); }
      return;
    }
    if (b.dataset.act === 'cancel' && !confirm(`Cancel this job? The results obtained so far remain available for 90 days, and unspent credits are returned.${open ? ' Its speed-up bid stops too.' : ''}`)) return;
    if (b.dataset.act === 'pause' && open && !confirm('Pause this job? Its speed-up bid is also stopped, because a paused job has no work to assign.')) return;
    // A paused or cancelled job has no work for the market: its speed-up bid is stopped first.
    if ((b.dataset.act === 'cancel' || b.dataset.act === 'pause') && open) await api('DELETE', `/me/sites/${id}/jobs/${b.dataset.job}/speedrun`).catch(() => null);
    if (b.dataset.act === 'fund') {
      const v = await dialog({ title: 'Get outside help', confirm: 'Set credits aside', esc, body: `
        <p>Idle readers of other sites process part of this job in exchange for your credits. Unspent credits are returned when the job ends.</p>
        <label class="field">Credits to spend<input type="number" name="credits" min="0.001" step="any" value="60" required></label>
        <p class="small muted">Your balance: <b>${credits(cap?.balance ?? 0)}</b> credits. 1 credit = 1 reference second of GPU work; 60 credits = 1 reference minute.</p>` });
      if (!v) return;
      try { await api('POST', `/sites/${id}/jobs/${b.dataset.job}/exchange`, { credits: Number(v.credits) }); toast('Credits set aside for outside help.'); void route(); } catch (x) { err('job-msg')(x); }
      return;
    }
    try { await api('POST', `/sites/${id}/jobs/${b.dataset.job}/${b.dataset.act}`); void route(); } catch (x) { err('job-msg')(x); }
  });
  if (mk) bindSell(ui(), id, mk, () => void route());
  if (!may('site.manage')) document.querySelectorAll<HTMLInputElement>('input[name=idle]').forEach(r => { r.disabled = true; });
  document.querySelectorAll<HTMLInputElement>('input[name=idle]').forEach(r => r.onchange = async () => {
    try { await api('PUT', `/me/sites/${id}/idle`, { choice: r.value }); msg('idle-msg', '<div class="notice">Saved.</div>'); }
    catch (x) { err('idle-msg')(x); }
  });
  on('#new-key', 'submit', async e => {
    e.preventDefault();
    const f = e.target as HTMLFormElement;
    try {
      const k = await api('POST', `/me/sites/${id}/api-keys`, { label: (f.elements.namedItem('label') as HTMLInputElement).value || 'API key', role: (f.elements.namedItem('role') as HTMLSelectElement).value });
      msg('key-msg', `<div class="notice">Copy this key now. It is displayed only once.<pre>${esc(k.key)}</pre></div>`);
    } catch (x) { err('key-msg')(x); }
  });
  document.querySelectorAll<HTMLButtonElement>('[data-revoke]').forEach(b => b.onclick = async () => {
    if (!confirm('Revoke this key? Scripts using it will stop working.')) return;
    await api('DELETE', `/me/sites/${id}/api-keys/${b.dataset.revoke}`); void route();
  });
  on('#hook', 'submit', async e => {
    e.preventDefault();
    const f = e.target as HTMLFormElement;
    try {
      const r = await api('PUT', `/me/sites/${id}/webhook`, { url: (f.elements.namedItem('url') as HTMLInputElement).value });
      await route();
      msg('hook-msg', `<div class="notice">Signing secret (shown once): <pre>${esc(r.secret)}</pre></div>`);
    } catch (x) { err('hook-msg')(x); }
  });
  on('#hook-test', 'click', async () => {
    const r = await api('POST', `/me/sites/${id}/webhook/test`);
    msg('hook-msg', 'status' in r ? `<div class="notice">Your endpoint answered HTTP ${esc(r.status)}.</div>` : `<div class="error">${esc(r.error)}</div>`);
  });
  on('#hook-del', 'click', async () => { await api('DELETE', `/me/sites/${id}/webhook`); void route(); });
  on('#consent-reset', 'click', async () => {
    if (!(await confirmDialog(ui(), `Ask every reader of ${esc(site.domain)} again?`, 'Every answer to the banner is forgotten, including agreements to lend. Each reader sees the banner again as on a first visit, and nobody lends until they agree again. This cannot be undone.', 'Ask every reader again'))) return;
    try { await api('POST', `/me/sites/${id}/consent-reset`, {}); msg('consent-reset-msg', 'Done. Readers see the banner again on their next page.'); } catch (e) { err('consent-reset-msg')(e); }
  });
  on('#remove', 'click', async () => {
    if (!(await confirmDialog(ui(), `Remove ${esc(site.domain)}?`, 'The site, its API keys, its shares with other organizations and its verification are deleted. Readers\' browsers stop getting work for it.', 'Remove site'))) return;
    await api('DELETE', `/me/sites/${id}`); go('/sites');
  });
  on('#share', 'submit', async e => {
    e.preventDefault();
    const f = e.target as HTMLFormElement;
    try {
      const r = await api('POST', `/me/sites/${id}/shares`, { org: (f.elements.namedItem('org') as HTMLInputElement).value.trim(), role: (f.elements.namedItem('role') as HTMLSelectElement).value });
      if (r.offer) { msg('share-msg', `<div class="notice small">${esc(r.message)}</div>`); f.reset(); return; }
      toast(`Shared with ${r.org.name}.`); void route();
    } catch (x) { err('share-msg')(x); }
  });
  document.querySelectorAll<HTMLButtonElement>('[data-unshare]').forEach(b => b.onclick = async () => {
    if (!(await confirmDialog(ui(), 'Stop sharing?', `${esc(b.dataset.name)} immediately loses access to ${esc(site.domain)}.`, 'Stop sharing'))) return;
    try { await api('DELETE', `/me/sites/${id}/shares/${b.dataset.unshare}`); void route(); } catch (x) { err('share-msg')(x); }
  });

  // Live progress while something is running.
  if (jobs.some(j => j.state === 'preparing' || j.state === 'active')) {
    const tick = async () => {
      if (!location.pathname.endsWith(`/sites/${id}`)) return;
      const fresh = (await api<{ jobs: any[] }>('GET', `/sites/${id}/jobs`).catch(() => ({ jobs }))).jobs;
      const el = document.getElementById('jobs');
      if (el) el.innerHTML = jobsTable(id, fresh, runs);
      if (fresh.some(j => j.state === 'preparing' || j.state === 'active')) poll = setTimeout(tick, 5000);
      else void route();
    };
    poll = setTimeout(tick, 5000);
  }
}

function sharingCard(site: any, shares: any[]): string {
  return `
    <div class="card">
      <h2>Sharing</h2>
      <p class="muted small">Let another organization work on ${esc(site.domain)}: <b>viewer</b> sees jobs, capacity and earnings;
      <b>developer</b> also runs jobs, webhooks and API keys. Domain, verification, selling and billing stay with your organization.</p>
      <p class="small muted">Enter <b>an organization ID</b> (shared at once), <b>the name of an organization you belong to</b>, or
      <b>the email of someone at the other organization</b>: they get an offer to accept into an organization they manage. For privacy,
      PageWatt never says whether an email has an account.</p>
      ${shares.length ? `<div class="table-wrap"><table><tr><th>Organization</th><th>Access</th><th>Since</th><th></th></tr>
        ${shares.map(s => `<tr><td>${esc(s.org.name)}<div class="small muted"><code>${esc(s.org.id)}</code></div></td><td>${roleBadge(s.role)}</td><td>${when(s.since)}</td>
        <td><button class="danger" data-unshare="${esc(s.org.id)}" data-name="${esc(s.org.name)}">Stop sharing</button></td></tr>`).join('')}</table></div>` : ''}
      <form class="row" id="share"><input type="text" name="org" placeholder="Organization ID, one of your organizations' names, or an email" aria-label="Share with" required style="flex:1">
        <select name="role" aria-label="Access"><option value="viewer">Viewer</option><option value="developer">Developer</option></select><button>Share</button></form>
      <div id="share-msg"></div>
    </div>`;
}

function verifyCard(site: any): string {
  return `
    <div class="card">
      <h2>Verify that you own ${esc(site.domain)}</h2>
      <p class="muted small">Only one of the two methods is needed.</p>
      <ol class="steps">
        <li><b>DNS record</b> (recommended): add a <code>TXT</code> record named <code>${esc(site.verify.dns.name)}</code> with the value
          <pre>${esc(site.verify.dns.value)}</pre></li>
        <li><b>Or a file</b>: publish <code>${esc(site.verify.file.url)}</code> containing
          <pre>${esc(site.verify.file.content)}</pre></li>
      </ol>
      <button class="primary" id="verify">Check now</button>
      <div id="verify-msg"></div>
    </div>`;
}

const credits = (milli: number) => (milli / 1000).toLocaleString('en-US', { maximumFractionDigits: milli % 1000 ? 2 : 0 });

function capacityCard(cap: any, siteId = 'site'): string {
  const kinds = ['own', 'earned', 'bought', 'math', 'platform'] as const;
  const days = [...new Set<string>(cap.days.map((d: any) => d.day))];
  const cell = (day: string, kind: string) => { const r = cap.days.find((d: any) => d.day === day && d.kind === kind); return r ? `${credits(r.milli)} <span class="muted small">(${r.tasks})</span>` : '—'; };
  const choice = (v: string, title: string, text: string, off = false) =>
    `<label class="choice${off ? ' muted' : ''}"><input type="radio" name="idle" value="${v}" ${cap.idle === v ? 'checked' : ''} ${off ? 'disabled' : ''}><span><b>${title}</b> <span class="muted small">${text}</span></span></label>`;
  return `
    <div class="card">
      <h2>Capacity and credits</h2>
      <p>Balance: <b>${credits(cap.balance)} ${term('credit', 'credits')}</b> <span class="muted small">(1 credit = 1 reference second, a standard unit of GPU work; credits are not money and can't be transferred)</span></p>
      <p class="muted small">When your own jobs are finished, the computing power lent by your readers can be used as follows:</p>
      ${choice('bank', 'Bank it', "it processes jobs for other sites, and you earn credits that can be spent on help for your own jobs.")}
      ${choice('math', 'Donate to math research', cap.mathAvailable
        ? 'readers\' graphics processors test possible factors of Mersenne numbers for <a href="https://www.mersenne.org/" target="_blank" rel="noopener">GIMPS</a>, a volunteer mathematics project. Nobody is paid and no credits are earned. The banner names the project before any such work starts.'
        : 'not available yet. Readers\' graphics processors will test possible factors of Mersenne numbers for <a href="https://www.mersenne.org/" target="_blank" rel="noopener">GIMPS</a>, a volunteer mathematics project, once GIMPS accepts PageWatt\'s program.', !cap.mathAvailable)}
      ${choice('off', 'Stop', 'readers work only for this site (the default).')}
      <div id="idle-msg"></div>
      <p class="muted small">Readers are told about this in the consent banner before anything runs. The banner also tells them that
      1 task in 100 (1%) goes to PageWatt's own public-data jobs, which keep the service free for your own traffic.</p>
      ${days.length ? `<details class="collapsible sub"><summary><h3>Capacity per day</h3><span class="muted small">${days.length} day${days.length === 1 ? '' : 's'} · credits of work (tasks)</span></summary>
        ${pagedTable('capacity', ['Day', 'Own work', 'Earned', 'Bought', 'Donated to math', 'PageWatt 1%'],
          days.map(d => [d, ...kinds.map(k => cell(d, k))]),
          days.map(d => [d, ...kinds.map(k => { const r = cap.days.find((x: any) => x.day === d && x.kind === k); return r ? r.milli / 1000 : 0; })]),
          `pagewatt-capacity-${siteId}.csv`)}</details>` : ''}
      ${cap.entries.length ? `<details class="collapsible sub"><summary><h3>Ledger</h3><span class="muted small">${cap.entries.length} entr${cap.entries.length === 1 ? 'y' : 'ies'} · every credit in and out</span></summary>
        ${pagedTable('ledger', ['When', 'What', 'Credits'],
          cap.entries.map((e: any) => [when(e.at), `${esc(e.kind)}${e.memo ? ` <span class="muted small">${esc(e.memo)}</span>` : ''}`,
            `<span class="${e.amount < 0 ? 'credit-minus' : 'credit-plus'}">${e.amount > 0 ? '+' : ''}${credits(e.amount)}</span>`]),
          cap.entries.map((e: any) => [new Date(e.at).toISOString(), e.kind, e.memo ?? '', e.amount / 1000]),
          `pagewatt-ledger-${siteId}.csv`)}</details>` : ''}
    </div>`;
}

/** When a finished job's results are erased (platform queue.ts RESULT_DAYS), or why they are kept. */
function erasesLine(j: any): string {
  if (j.erases === undefined) return '';
  if (j.erases === null) return `<div class="small muted" title="Results in use are not erased: the search index of the site and jobs that check the site regularly.">Kept while in use</div>`;
  const days = Math.ceil((j.erases - Date.now()) / 864e5);
  return `<div class="small ${days <= 7 ? '' : 'muted'}" title="Results are erased 90 days after a job ends. Download them before if they are needed.">Erased ${days <= 1 ? 'within a day' : `in ${days} days`}</div>`;
}

function jobsTable(site: string, jobs: any[], runs: Map<string, Speedrun>): string {
  if (!jobs.length) return '<p class="muted">No jobs yet.</p>';
  const label: Record<string, string> = { preparing: 'reading your pages', active: 'running', paused: 'paused', done: 'done', cancelled: 'cancelled', failed: 'failed' };
  return `<table><tr><th>Job</th><th>State</th><th>Progress</th><th></th></tr>${jobs.map(j => {
    const pct = j.tasks ? j.done / j.tasks : 0;
    const progress = j.state === 'preparing'
      ? `${j.pages?.read ?? 0} of ${j.pages?.found ?? '?'} pages read · ${j.tasks} passages`
      : `${j.done} of ${j.tasks} ${j.name?.startsWith('transcripts') ? 'audio pieces' : 'passages'} · ${j.verified} ${term('double-checked', 'double-checked')}`
        + (j.failed ? ` · ${j.failed} given up after repeated failures` : '')
        + (j.exchange ? (['done', 'cancelled'].includes(j.state)
          ? ` · outside help: ${credits(j.exchange.spent)} credits spent`
          : ` · outside help: ${credits(j.exchange.spent)} of ${credits(j.exchange.budget)} credits spent`) : '')
        + speedrunLine(ui(), runs.get(j.id));
    const actions = [
      j.state === 'active' ? `<button data-act="pause" data-job="${esc(j.id)}">Pause</button>` : '',
      speedrunAction(ui(), j, runs.get(j.id)),
      ['active', 'paused'].includes(j.state) ? `<button data-act="fund" data-job="${esc(j.id)}" title="Spend credits so other sites' idle readers help with this job">Get outside help</button>` : '',
      j.state === 'paused' ? `<button data-act="resume" data-job="${esc(j.id)}">Resume</button>` : '',
      ['active', 'paused', 'preparing'].includes(j.state) ? `<button class="danger" data-act="cancel" data-job="${esc(j.id)}">Cancel</button>` : '',
      ['done', 'cancelled', 'failed'].includes(j.state) ? `<button class="danger" data-act="delete" data-job="${esc(j.id)}">Delete</button>` : '',
      j.done && j.name?.startsWith('transcripts')
        ? ['text', 'marked', 'srt', 'vtt', 'json'].map(f => `<a href="https://api.pagewatt.com/v1/sites/${esc(site)}/jobs/${esc(j.id)}/transcript?format=${f}" target="_blank" rel="noopener" title="${TRANSCRIPT_HELP[f]}">${f === 'text' ? 'Transcript' : f === 'marked' ? 'unsure words marked' : f.toUpperCase()}</a>`).join(' · ')
        : j.done ? `<a href="https://api.pagewatt.com/v1/sites/${esc(site)}/jobs/${esc(j.id)}/results" target="_blank" rel="noopener">Results</a>` : '',
      j.done ? `<a href="https://api.pagewatt.com/v1/sites/${esc(site)}/jobs/${esc(j.id)}/results.jsonl" target="_blank" rel="noopener" title="Every result, one JSON object per line">JSONL</a>` : '',
      j.done && /^(alt-text|ocr)/.test(j.name ?? '') ? `<a href="https://api.pagewatt.com/v1/sites/${esc(site)}/jobs/${esc(j.id)}/alt-text" target="_blank" rel="noopener" title="Image URL → alt text, to apply on your site (see the Alt text guide)">Alt text export</a>` : ''
    ].join(' ');
    return `<tr><td><b>${esc(j.name)}</b><div class="small muted">${when(j.created)}</div></td>
      <td><span class="badge ${j.state === 'done' ? 'ok' : j.state === 'failed' ? 'warn' : ''}">${esc(label[j.state] ?? j.state)}</span>${j.error ? `<div class="small">${esc(j.error)}</div>` : ''}${erasesLine(j)}</td>
      <td><div class="bar"><i style="width:${Math.round(pct * 100)}%"></i></div><div class="small muted">${progress}</div></td>
      <td>${actions}</td></tr>`;
  }).join('')}</table>`;
}

void route();

/** Transcription languages: measured ones first (with their error rate and quality word), then "Other language (code)". */
function languageOptions(): string {
  const named = MEASURED_LANGUAGES.map(l => {
    const rate = Number.isFinite(l.small) ? `: ${qualityLabel(l.small)}, ${(l.small * 100).toFixed(0)}% ${transcriptMetric(l.code).toUpperCase()}` : '';
    return `<option value="${l.code}">${WHISPER_LANGUAGES[l.code]}${rate}</option>`;
  }).join('');
  return named + '<option value="other">Other language (code)…</option>';
}
