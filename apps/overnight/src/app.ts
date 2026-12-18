// Overnight mode: the runner in an installable app, for devices left charging.
// Runs only after Start, while the page is visible, while charging, and not on mobile data.
// Its work goes to PageWatt's own public-data jobs and open-data causes (site "platform").

import { describeJob, Runner, type RunnerView } from '@pagewatt/runner';
import { detectDevice, type Device } from '@pagewatt/runner/device';
import { fitsDevice, type Backend, type JobSpec } from '@pagewatt/spec';
import { initThemeSwitch } from '@pagewatt/design/theme';

initThemeSwitch();

const API = 'https://api.pagewatt.com';
const IMPACT = 'https://impact.pagewatt.com';
const SITE = 'platform';
const CAPS = [10, 30, 50];
const STORE = 'pagewatt:';

interface Battery extends EventTarget { charging: boolean; level: number }
interface Connection extends EventTarget { type?: string; saveData?: boolean }
interface Work { task: string; preset?: string; model: string; dtype: JobSpec['model']['dtype']; bytes: JobSpec['model']['bytes']; kind?: string; name?: string }

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const nav = navigator as Navigator & { getBattery?: () => Promise<Battery>; connection?: Connection; wakeLock?: { request(t: 'screen'): Promise<EventTarget & { release(): Promise<void> }> } };

let device: Device;
let battery: Battery | null = null;
let cap = Number(localStorage.getItem(STORE + 'overnight-cap')) || 30;
let runner: Runner | null = null;

/** Why work can't run right now, or null. Checked by the runner before and during work. */
function gate(): string | null {
  if (battery && !battery.charging) return 'Waiting for the charger';
  const c = nav.connection;
  if (c?.saveData) return 'Waiting: data saver is on';
  // Only some browsers say which network is in use (Chrome on Android does); unknown is allowed.
  if (c?.type && !['wifi', 'ethernet', 'unknown', 'other'].includes(c.type)) return c.type === 'none' ? 'Waiting for a network' : 'Waiting for Wi-Fi';
  return null;
}

// ---- Setup screen ----

async function setup() {
  // Overnight devices are plugged in and idle: they take large models (up to 5 GB), memory permitting.
  device = { ...(await detectDevice()), largeModels: true };
  battery = await nav.getBattery?.().catch(() => null) ?? null;
  battery?.addEventListener('chargingchange', () => { renderChecks(); runner?.recheck(); });
  nav.connection?.addEventListener('change', () => { renderChecks(); runner?.recheck(); });
  renderCaps();
  renderChecks();
  void renderWork();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  const standalone = matchMedia('(display-mode: standalone)').matches;
  $('install').textContent = standalone ? '' : device.mobile
    ? 'Tip: add this page to your home screen (browser menu → Install app or Add to Home screen) to open it full screen.'
    : 'Tip: you can install this page as an app from the address bar.';
  const key = localStorage.getItem(STORE + 'key');
  if (key) $<HTMLAnchorElement>('impact').href = `${IMPACT}/#k=${encodeURIComponent(key)}`;
  $('plugged').querySelector('input')!.addEventListener('change', renderChecks);
  $('start').addEventListener('click', start);
}

/** What stops overnight mode from starting on this device at all (not a temporary wait). */
function blocker(): string | null {
  if (!device.backends.length) return "This browser can't run the AI models (no WebAssembly).";
  if (!battery && device.mobile) return "This browser can't tell whether the device is charging, so overnight mode can't run here. Try Chrome or Edge on Android.";
  if (!battery && !$('plugged').querySelector('input')!.checked) return 'Tick "This computer is plugged in" first.';
  return null;
}

function renderChecks() {
  const c = nav.connection;
  const row = (ok: boolean | null, text: string) => `<li class="${ok === null ? 'unknown' : ok ? 'ok' : 'no'}"><span aria-hidden="true">${ok === null ? '?' : ok ? '✓' : '·'}</span> ${esc(text)}</li>`;
  const net = c?.saveData ? row(false, 'Data saver is on: it waits until you turn it off.')
    : c?.type === 'wifi' || c?.type === 'ethernet' ? row(true, `On ${c.type === 'wifi' ? 'Wi-Fi' : 'a wired connection'}.`)
    : c?.type && c.type !== 'unknown' && c.type !== 'other' ? row(false, 'Not on Wi-Fi: it waits for Wi-Fi before downloading anything.')
    : row(null, "This browser doesn't say which network it uses: start only on Wi-Fi or a wired connection.");
  $('checks').innerHTML = [
    device.backends.includes('webgpu') ? row(true, 'Graphics chip available (WebGPU).') : device.backends.length ? row(null, 'No WebGPU here: it would use the processor, capped at 30%.') : row(false, "Can't run AI models in this browser."),
    battery ? (battery.charging ? row(true, `Charging (${Math.round(battery.level * 100)}%).`) : row(false, 'Not charging: it waits until you plug in.'))
      : row(null, device.mobile ? "Can't tell whether it is charging." : "Can't tell whether it is plugged in."),
    net,
    'wakeLock' in navigator ? row(true, 'Can keep the screen on while it works.') : row(null, "Can't keep the screen on: set the screen to stay on while charging, or work stops when it turns off.")
  ].join('');
  $('plugged').hidden = !!battery || device.mobile;
  const why = blocker();
  $<HTMLButtonElement>('start').disabled = !!why;
  $('why').textContent = why ?? (gate() ? `${gate()}: you can start now, it begins when ready.` : '');
}

function renderCaps() {
  const gpu = device.backends.includes('webgpu');
  $('caps').innerHTML = CAPS.map(c => `<label><input type="radio" name="cap" value="${c}" ${c === cap ? 'checked' : ''} ${!gpu && c > 30 ? 'disabled' : ''}> ${c}%</label>`).join('');
  $('caps').querySelectorAll('input').forEach(i => i.addEventListener('change', () => {
    cap = Number(i.value);
    localStorage.setItem(STORE + 'overnight-cap', String(cap));
    renderCapNote();
  }));
  renderCapNote();
}
function renderCapNote() {
  $('capnote').textContent = `Works at most ${cap}% of the time and rests the rest, so the device stays cool and quiet.` +
    (device.backends.includes('webgpu') ? '' : ' Without a graphics chip the cap is 30% at most.');
}

async function renderWork() {
  try {
    const r = await fetch(`${API}/v1/sites/${SITE}/info`, { credentials: 'omit' });
    const { jobs, elsewhere } = await r.json() as { jobs: Work[]; elsewhere: Work[] };
    const all = [...jobs.map(j => ({ ...j, kind: 'platform' })), ...(elsewhere ?? [])];
    const fits = (w: Work) => device.backends.find(b => fitsDevice({ model: { dtype: w.dtype, bytes: w.bytes } } as JobSpec, b, device).ok);
    const usable = all.filter(fits);
    const mb = (w: Work) => Math.round((w.bytes[fits(w) as Backend] ?? 0) / 1e6);
    const label = (w: Work) => w.kind === 'cause' ? `an open-data cause: ${describeJob(w)} (results published under CC0)` : `PageWatt's own public-data jobs: ${describeJob(w)}`;
    $('work').innerHTML = `<h2>What it works on</h2>` + (usable.length
      ? `<ul>${usable.map(w => `<li>${esc(label(w))}. Model ${esc(w.model)}, about ${mb(w)} MB to download once.</li>`).join('')}</ul>`
      : `<p>${all.length ? 'The open work right now needs a bigger device than this one.' : 'No open work right now.'} Overnight mode waits and checks every few minutes, so you can leave it running.</p>`) +
      `<p class="small muted">Work goes to open-data causes first chosen by PageWatt (the first: a free semantic search index of public-domain books from Project Gutenberg), and to PageWatt's own public-data jobs.</p>`;
  } catch {
    $('work').innerHTML = `<h2>What it works on</h2><p>Can't reach PageWatt right now. Open-data causes and PageWatt's own public-data jobs.</p>`;
  }
}

// ---- Night screen ----

let wakeLock: { release(): Promise<void> } | null = null;
async function keepScreenOn() {
  if (document.visibilityState !== 'visible' || $('night').hidden) return;
  try { wakeLock = await nav.wakeLock!.request('screen'); } catch { wakeLock = null; }
}

let started = 0, moveTimer = 0, dimTimer = 0;

const night: RunnerView = {
  showMeter(handlers, impactUrl) {
    $('setup').hidden = true;
    $('night').hidden = false;
    document.documentElement.classList.add('dark');
    if (impactUrl) $<HTMLAnchorElement>('nightImpact').href = impactUrl; else $('nightImpact').hidden = true;
    const pause = $<HTMLButtonElement>('pause');
    pause.textContent = 'Pause';
    pause.onclick = () => {
      if (pause.textContent === 'Pause') { pause.textContent = 'Resume'; handlers.pause(); } else { pause.textContent = 'Pause'; handlers.resume(); }
    };
    $('stop').onclick = handlers.stop;
    $('hint').textContent = 'wakeLock' in navigator ? 'The screen stays on while this page is open. Tap to brighten.' : 'Keep the screen on, or work stops when it turns off. Tap to brighten.';
    started = Date.now();
    void keepScreenOn();
    // Small moves and dimming protect the screen from burn-in.
    clearInterval(moveTimer);
    moveTimer = window.setInterval(() => {
      const p = $('panel');
      p.style.transform = `translate(${Math.round((Math.random() - 0.5) * 60)}px, ${Math.round((Math.random() - 0.5) * 80)}px)`;
      renderTonight();
    }, 60_000);
    brighten();
  },
  setStatus(status, detail, active, fraction) {
    $('status').textContent = status;
    $('detail').textContent = detail;
    $('dot').classList.toggle('on', active);
    const bar = $('bar');
    bar.classList.toggle('off', fraction === undefined);
    if (fraction !== undefined) bar.querySelector('i')!.style.width = `${Math.round(fraction * 100)}%`;
    renderTonight();
  },
  hide() {
    clearInterval(moveTimer);
    void wakeLock?.release().catch(() => {});
    wakeLock = null;
    $('night').hidden = true;
    $('setup').hidden = false;
    document.documentElement.classList.remove('dark');
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    runner = null;
    renderChecks();
  }
};

function renderTonight() {
  const mins = Math.floor((Date.now() - started) / 60_000);
  $('tonight').textContent = `Running ${mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h ${mins % 60} min`} · cap ${cap}%`;
}

function brighten() {
  document.body.classList.remove('dim');
  clearTimeout(dimTimer);
  dimTimer = window.setTimeout(() => document.body.classList.add('dim'), 20_000);
}

function start() {
  if (blocker()) return;
  runner = new Runner({ site: SITE, api: API, impact: IMPACT, cap, view: night, gate, doneLabel: '', countVisit: false, largeModels: true });
  // Full screen is optional: the page works the same without it.
  void document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
  // What the contributor was told about: PageWatt's own jobs (this "site") and open-data causes.
  void runner.start(['own', 'platform', 'cause']);
}

document.addEventListener('visibilitychange', () => void keepScreenOn());
$('night').addEventListener('pointerdown', brighten);
$('night').addEventListener('keydown', brighten);
void setup();
