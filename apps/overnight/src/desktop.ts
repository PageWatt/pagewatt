// The desktop worker (apps/desktop): this page runs in a background browser started by the PageWatt launcher
// (Windows: the computer's own Edge, headless; Linux: Chrome or Chromium). The launcher serves it at
// http://127.0.0.1:47213/ as a same-origin proxy of overnight.pagewatt.com, plus a few local endpoints:
//   GET  /__pw/info        {version, host, os}
//   GET  /__pw/conditions  {idleSeconds, onBattery, fullscreen, pausedUntil, command}  (null when unknown)
//   POST /__pw/state       {state, title, detail, org}  → tray icon tooltip and menu
//   POST /__pw/open        {url}  opens the member's own browser (dashboard URLs only)
// Everything else is set on the dashboard (Computers page) and read here from the heartbeat: what work it
// takes, its GPU share, hours, battery and "only while I'm away". Pairing: SPEC §6.5, platform desktop.ts.

import { Runner, type RunnerView } from '@pagewatt/runner';
import { detectDevice } from '@pagewatt/runner/device';

const API = (import.meta.env.VITE_PAGEWATT_API as string | undefined) ?? 'https://api.pagewatt.com';
const DASHBOARD = (import.meta.env.VITE_DASHBOARD_URL as string | undefined) ?? 'https://dashboard.pagewatt.com';
const PAIRED = 'pagewatt:desktop-paired';
const HEARTBEAT_MS = 60_000;

interface Paired { device: string; secret: string; org: string; orgName: string }
interface Settings {
  private: boolean; exchange: boolean; market: boolean; gpu: number; battery: boolean; idleMinutes: number;
  pauseFullscreen: boolean; hours: [number, number] | null; paused: boolean; creditSite: string | null;
}
interface Conditions { idleSeconds: number | null; onBattery: boolean | null; fullscreen: boolean | null; pausedUntil: number; command: 'signin' | 'signout' | null }
interface Info { version: string; host: string; os: string }

const paired = (): Paired | null => { try { return JSON.parse(localStorage.getItem(PAIRED) ?? 'null') as Paired | null; } catch { return null; } };
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function local<T>(path: string, body?: object): Promise<T | null> {
  try {
    const r = await fetch(`/__pw/${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    return r.ok ? await r.json() as T : null;
  } catch { return null; }
}

let lastState = '';
/** What the tray icon shows. */
function report(state: 'signin' | 'working' | 'waiting' | 'paused' | 'error' | 'signed-out', title: string, detail = '') {
  const p = paired();
  const s = JSON.stringify({ state, title, detail, org: p?.orgName ?? null });
  document.getElementById('status')!.textContent = `${title}${detail ? ` · ${detail}` : ''}`;
  if (s === lastState) return;
  lastState = s;
  void local('state', JSON.parse(s));
}

async function api<T>(path: string, body: object, auth?: string): Promise<{ status: number; data: T & { error?: string } }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth) headers.authorization = `Fleet ${auth}`;
  const r = await fetch(API + path, { method: 'POST', credentials: 'omit', headers, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => ({})) as T & { error?: string } };
}

// ---- Sign-in: a random code, opened in the member's own browser, approved on the dashboard ----

async function signIn(info: Info): Promise<Paired | null> {
  const { deviceKeys, contributorKey } = await import('@pagewatt/fleet/device');
  const keys = await deviceKeys();
  const contributor = contributorKey();
  const code = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const label = (info.host || 'Computer').replace(/[^\p{L}\p{N} ._'()-]/gu, '').slice(0, 60) || 'Computer';
  const made = await api('/v1/fleet/pair', { code, publicKey: keys.publicJwk, contributor, label });
  if (made.status !== 200) { report('error', "Can't reach PageWatt", made.data.error ?? `answer ${made.status}`); return null; }
  await local('open', { url: `${DASHBOARD}/computers/connect#code=${code}` });
  report('signin', 'Waiting for you to connect this computer', 'Approve it in the browser page that just opened (or use "Sign in" in the menu).');
  const until = Date.now() + 15 * 60_000;
  while (Date.now() < until) {
    await sleep(3000);
    const c = await api<{ pending?: boolean } & Partial<Paired>>('/v1/fleet/claim', { code, contributor });
    if (c.status === 200 && c.data.secret && c.data.device) {
      const p: Paired = { device: c.data.device, secret: c.data.secret, org: c.data.org ?? '', orgName: c.data.orgName ?? '' };
      localStorage.setItem(PAIRED, JSON.stringify(p));
      return p;
    }
    if (c.status === 404) break;
    const cond = await local<Conditions>('conditions');
    if (cond?.command === 'signin') return signIn(info); // asked again from the tray: a fresh code
  }
  report('signed-out', 'Not connected', 'The connection request expired. Choose "Sign in" in the menu to try again.');
  return null;
}

// ---- Working ----

let settings: Settings | null = null;
let sells = false;
let cond: Conditions = { idleSeconds: null, onBattery: null, fullscreen: null, pausedUntil: 0, command: null };
let runner: Runner | null = null;
let runnerCap = 0;
let token = { token: '', expires: 0 };
let status = { state: 'waiting', detail: '' };
let gpu = '';

async function freshToken(p: Paired): Promise<string> {
  if (token.expires - Date.now() < 60_000) {
    const { contributorKey } = await import('@pagewatt/fleet/device');
    const r = await api<typeof token>('/v1/fleet/token', { device: p.device, contributor: contributorKey(), secret: p.secret });
    if (r.status === 403) throw new Error('removed');
    if (r.status !== 200) throw new Error(r.data.error ?? `answer ${r.status}`);
    token = r.data;
  }
  return token.token;
}

/** Why work can't run now (the settings and the launcher's conditions), or null. */
function gate(): string | null {
  const s = settings;
  if (!s) return 'Reading its settings';
  if (s.paused) return 'Paused from the dashboard';
  if (cond.pausedUntil > Date.now()) return `Paused until ${new Date(cond.pausedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  if (!s.private && !s.exchange && !s.market) return 'No kind of work is ticked on the dashboard';
  if (s.hours) {
    const h = new Date().getHours(), [from, to] = s.hours;
    const inside = from < to ? h >= from && h < to : h >= from || h < to;
    if (!inside) return `Works from ${from}:00 to ${to}:00`;
  }
  if (cond.onBattery && !s.battery) return 'On battery: waiting for the charger';
  if (s.pauseFullscreen && cond.fullscreen) return 'Paused while a full-screen app runs';
  if (s.idleMinutes > 0 && cond.idleSeconds !== null && cond.idleSeconds < s.idleMinutes * 60) return `Waiting until you are away (${s.idleMinutes} min)`;
  return null;
}

const view: RunnerView = {
  showMeter() {},
  setStatus(title, detail, active) {
    // The runner speaks for a web page ("this site may be paid"); here the earnings go to the organization.
    detail = detail?.replace(/this site/g, 'your organization');
    status = { state: active ? 'working' : 'waiting', detail: `${title}${detail ? ` · ${detail}` : ''}` };
    const why = gate();
    report(why ? (why.startsWith('Paused') ? 'paused' : 'waiting') : active ? 'working' : 'waiting', why ?? title, why ? '' : detail);
  },
  hide() { runner = null; }
};

async function startRunner(p: Paired) {
  const [{ fleetHooks }, { deviceKeys, contributorKey, unwrapAll }] = await Promise.all([import('@pagewatt/fleet'), import('@pagewatt/fleet/device')]);
  const info = await api<{ wraps: Parameters<typeof unwrapAll>[0] }>('/v1/fleet/keys', { contributor: contributorKey() }, await freshToken(p));
  const keys = await unwrapAll(info.data.wraps ?? [], await deviceKeys());
  runnerCap = settings!.gpu;
  runner = new Runner({
    site: 'fleet', api: API, cap: runnerCap, view, gate, doneLabel: p.orgName ? `for ${p.orgName}` : 'done', countVisit: false, largeModels: true,
    fleet: fleetHooks({ token: () => freshToken(p), keys, version: Math.max(0, ...keys.keys()) })
  });
  void runner.start(['own', 'exchange', 'market']);
}

async function heartbeat(p: Paired): Promise<'ok' | 'removed' | 'offline'> {
  try {
    const { contributorKey } = await import('@pagewatt/fleet/device');
    const r = await api<{ settings: Settings; sells: boolean; orgName: string; label: string }>('/v1/fleet/heartbeat', {
      contributor: contributorKey(),
      status: { state: gate() ? 'waiting' : status.state, detail: gate() ?? status.detail, gpu, version: info.version, os: info.os }
    }, await freshToken(p));
    if (r.status === 401 || r.status === 403) return 'removed';
    if (r.status !== 200) return 'offline';
    settings = r.data.settings;
    sells = r.data.sells;
    if (r.data.orgName && r.data.orgName !== p.orgName) localStorage.setItem(PAIRED, JSON.stringify({ ...p, orgName: r.data.orgName }));
    return 'ok';
  } catch (e) {
    return (e as Error).message === 'removed' ? 'removed' : 'offline';
  }
}

let info: Info = { version: '?', host: '', os: '' };

async function main() {
  info = await local<Info>('info') ?? info;
  const device = await detectDevice();
  if (!device.backends.length) { report('error', "This browser can't run AI models", 'No WebGPU or WebAssembly.'); return; }
  gpu = device.backends.includes('webgpu') ? 'WebGPU' : 'CPU only';
  try { const a = await (navigator as Navigator & { gpu?: { requestAdapter(): Promise<{ info?: { vendor: string; architecture: string } } | null> } }).gpu?.requestAdapter(); if (a?.info) gpu = `${a.info.vendor} ${a.info.architecture}`.trim(); } catch { /* keep WebGPU */ }

  for (;;) {
    let p = paired();
    if (!p) {
      report('signed-out', 'Not connected', 'Choose "Sign in" in the menu to connect this computer to your PageWatt account.');
      // First start: sign in right away. Later (after signing out), wait for "Sign in" from the tray.
      if (localStorage.getItem('pagewatt:desktop-signed-out') !== '1' || (await local<Conditions>('conditions'))?.command === 'signin') p = await signIn(info);
      if (!p) { await sleep(5000); continue; }
      localStorage.removeItem('pagewatt:desktop-signed-out');
    }
    let next = 0;
    for (;;) {
      if (Date.now() >= next) {
        const h = await heartbeat(p);
        next = Date.now() + HEARTBEAT_MS;
        if (h === 'removed') {
          runner?.stop(); runner = null; localStorage.removeItem(PAIRED); localStorage.setItem('pagewatt:desktop-signed-out', '1');
          report('signed-out', 'Removed from the dashboard', 'Choose "Sign in" in the menu to connect it again.');
          break;
        }
        if (h === 'offline' && !settings) report('error', "Can't reach PageWatt", 'Retrying every minute.');
        if (settings && runner && settings.gpu !== runnerCap) { runner.stop(); runner = null; } // a new GPU share: restart
        if (settings && !runner) await startRunner(p).catch(e => report('error', "Can't start", (e as Error).message));
      }
      cond = await local<Conditions>('conditions') ?? cond;
      if (cond.command === 'signout') {
        runner?.stop(); runner = null; settings = null;
        localStorage.removeItem(PAIRED); localStorage.setItem('pagewatt:desktop-signed-out', '1');
        report('signed-out', 'Signed out', 'This computer no longer works for PageWatt. Remove it on the dashboard too if you won\'t use it again.');
        break;
      }
      runner?.recheck();
      const why = gate();
      if (why) report(why.startsWith('Paused') ? 'paused' : 'waiting', why);
      await sleep(5000);
    }
  }
}

void main();
