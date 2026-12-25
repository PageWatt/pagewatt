// bench.pagewatt.com: a GPU speed test in the style of internet speed tests. It runs the embed model of the
// PageWatt benchmark at full speed on WebGPU and shows the speed against the reference laptop as it goes.
// Results are sent to api.pagewatt.com/v1/speed only when the visitor presses "Send this result".

import { initThemeSwitch } from '@pagewatt/design/theme';
import { Sandbox } from '@pagewatt/runner/sandbox';
import { REFERENCE_SPEEDS, type JobSpec } from '@pagewatt/spec';
import { isMobile } from '@pagewatt/runner/device';
import job from '../../../packages/spec/examples/embed-minilm.job.json';
import { TEXT_CORPUS } from '../../../bench/src/samples.ts';

const API = 'https://api.pagewatt.com';
const JOB = job as unknown as JobSpec;
const REF = REFERENCE_SPEEDS[JOB.model.sha256]!.perSecond; // characters per second on the reference laptop
const BATCH = 16;

initThemeSwitch();
const $ = (k: string) => document.querySelector<HTMLElement>(`[data-v="${k}"]`)!;
const btn = (k: string) => document.querySelector<HTMLButtonElement>(`[data-a="${k}"]`)!;
const fmt = (x: number) => x >= 10 ? x.toFixed(0) : x >= 1 ? x.toFixed(1) : x.toFixed(2);

type Cls = 'computer' | 'phone' | 'tablet';
function device(): { cls: Cls; os: string; browser: string } {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string; mobile?: boolean } };
  const ua = nav.userAgent;
  const mobile = isMobile(nav);
  const tablet = mobile && (Math.min(screen.width, screen.height) >= 600 || /iPad|Macintosh/.test(ua));
  const os = nav.userAgentData?.platform || (/Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) || (/Macintosh/.test(ua) && mobile) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : 'unknown');
  const browser = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'unknown';
  return { cls: !mobile ? 'computer' : tablet ? 'tablet' : 'phone', os, browser };
}
const CLASS_NAMES: Record<string, string> = { computer: 'Computer', phone: 'Phone', tablet: 'Tablet' };

/** The big number glides toward the latest speed, like the needle of a speed test. */
let shown = 0, target = 0, max = 1;
function animate() {
  shown += (target - shown) * 0.12;
  $('value').textContent = fmt(shown);
  max = Math.max(max, target * 1.25);
  ($('bar') as HTMLElement).style.width = `${Math.min(100, shown / max * 100)}%`;
  requestAnimationFrame(animate);
}
requestAnimationFrame(animate);

interface Point { t: number; units: number; busy: number }
let result: null | { at: number; cls: Cls; os: string; browser: string; gpu: string; f16: boolean; speed: number; sustained: number; seconds: number } = null;

async function start() {
  const start = btn('start');
  start.disabled = true;
  $('result').hidden = true;
  const status = (s: string) => { $('status').textContent = s; };
  const gpuApi = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<any> } }).gpu;
  const adapter = await gpuApi?.requestAdapter().catch(() => null);
  if (!adapter) { status('This browser does not offer WebGPU, so PageWatt cannot use its graphics processor. Recent Chrome, Edge and Safari (iOS 26 and later) have it.'); start.disabled = false; return; }
  const info = adapter.info ?? {};
  const gpu = [info.vendor, info.architecture, info.description].filter(Boolean).join(' ').trim() || 'unknown';
  const f16 = adapter.features?.has('shader-f16') === true;
  const d = device();
  const long = (document.querySelector('[data-a="long"]') as HTMLInputElement).checked;
  const asked = Number(new URLSearchParams(location.search).get('seconds')); // ?seconds=… for a shorter or longer run
  const duration = (asked >= 30 && asked <= 1800 ? asked : long ? 600 : 120) * 1000;

  const sandbox = new Sandbox();
  sandbox.onProgress = (a, b) => status(`Downloading the model: ${Math.round(a / 1e6)} of ${Math.round(b / 1e6)} MB`);
  status('Downloading the model (about 90 MB, once; later tests use the saved copy)…');
  try { await sandbox.load(JOB, 'webgpu'); }
  catch (e) { status(`The model could not start on this graphics processor: ${(e as Error).message}`); sandbox.kill(); start.disabled = false; return; }

  status('Measuring…');
  const points: Point[] = [];
  const texts = TEXT_CORPUS.long;
  const t0 = performance.now();
  let i = 0, warm = false, stopped = '', hiddenMs = 0, hiddenAt = document.hidden ? performance.now() : 0;
  // The test keeps running in a hidden tab (it is a test the visitor started, not lending), but the screen is kept
  // on where the browser allows it, since phones slow down or freeze pages when the screen locks.
  type Lock = { release(): Promise<void> };
  let lock: Lock | null = null;
  const wake = async () => { lock = await (navigator as Navigator & { wakeLock?: { request(t: 'screen'): Promise<Lock> } }).wakeLock?.request('screen').catch(() => null) ?? null; };
  const onVisibility = () => {
    if (document.hidden) hiddenAt = performance.now();
    else { if (hiddenAt) hiddenMs += performance.now() - hiddenAt; hiddenAt = 0; void wake(); }
  };
  document.addEventListener('visibilitychange', onVisibility);
  void wake();
  while (performance.now() - t0 < duration && !stopped) {
    const batch = Array.from({ length: BATCH }, () => texts[i++ % texts.length]!);
    const r = await sandbox.run(batch).catch((e: Error) => { stopped = `The test stopped: ${e.message}`; return null; });
    if (!r) break;
    if (!warm) { warm = true; continue; } // the first batch compiles the GPU programs
    const units = batch.reduce((n, s) => n + s.length, 0);
    points.push({ t: performance.now() - t0, units, busy: r.busySeconds });
    const recent = points.slice(-5);
    target = recent.reduce((n, p) => n + p.units, 0) / recent.reduce((n, p) => n + p.busy, 0) / REF;
    const left = Math.max(0, Math.ceil((duration - (performance.now() - t0)) / 1000));
    status(`Measuring… ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left`);
  }
  document.removeEventListener('visibilitychange', onVisibility);
  if (hiddenAt) hiddenMs += performance.now() - hiddenAt;
  void (lock as Lock | null)?.release().catch(() => {});
  sandbox.kill();
  start.disabled = false;
  start.textContent = 'Test again';
  const seconds = points.length ? points.at(-1)!.t / 1000 : 0;
  if (seconds < 20) { status(stopped || 'The test was too short to give a result.'); return; }
  const rate = (ps: Point[]) => ps.reduce((n, p) => n + p.units, 0) / ps.reduce((n, p) => n + p.busy, 0) / REF;
  const firstMin = points.filter(p => p.t <= 60_000), lastMin = points.filter(p => p.t >= points.at(-1)!.t - 60_000);
  const speed = rate(firstMin.length ? firstMin : points), sustained = rate(lastMin);
  target = sustained;
  result = { at: Date.now(), ...d, gpu, f16, speed, sustained, seconds };
  keep(result, false);
  status(stopped || (hiddenMs > 5000 ? `Done. The tab was hidden for ${Math.round(hiddenMs / 1000)} seconds; browsers may slow down hidden tabs, especially on phones.` : 'Done.'));
  $('first').textContent = `${fmt(speed)}×`;
  $('last').textContent = `${fmt(sustained)}×${sustained < speed * 0.85 ? ' (slower when warm)' : ''}`;
  $('device').textContent = `${CLASS_NAMES[d.cls]}, ${d.os}, ${d.browser}`;
  $('gpu').textContent = gpu;
  const cap = d.cls === 'computer' ? 0.3 : 0.1;
  $('meaning').textContent = `On a website, PageWatt would use at most ${cap * 100}% of this ${d.cls === 'computer' ? 'computer' : d.cls}'s graphics processor by default, so a visit of three minutes would do about ${fmt(180 * cap * sustained)} seconds of the reference laptop's full-speed work.`;
  btn('send').disabled = false;
  $('sent').textContent = '';
  $('result').hidden = false;
}

async function send() {
  if (!result) return;
  btn('send').disabled = true;
  const r = await fetch(`${API}/v1/speed`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ class: result.cls, os: result.os, browser: result.browser, gpu: result.gpu, f16: result.f16, speed: result.speed, sustained: result.sustained, seconds: result.seconds }) }).catch(() => null);
  $('sent').textContent = r?.ok ? 'Sent. Thank you.' : `Not sent${r ? ` (${(await r.json().catch(() => ({}))).error ?? r.status})` : ''}.`;
  if (r?.ok) keep(result, true);
  if (!r?.ok) btn('send').disabled = false;
}

function copy() {
  if (!result) return;
  const text = `PageWatt GPU speed test: ${fmt(result.speed)}× first minute, ${fmt(result.sustained)}× last minute (${Math.round(result.seconds)} s), ${CLASS_NAMES[result.cls]} ${result.os} ${result.browser}, GPU ${result.gpu}${result.f16 ? ', shader-f16' : ''}. https://bench.pagewatt.com/`;
  void navigator.clipboard.writeText(text).then(() => { $('sent').textContent = 'Copied.'; });
}

/** This browser's own results, kept in localStorage only: they are never listed publicly. */
const KEY = 'pagewatt-speed-results';
type Saved = { at: number; speed: number; sustained: number; seconds: number; gpu: string; sent: boolean };
const saved = (): Saved[] => { try { return JSON.parse(localStorage.getItem(KEY) ?? '[]') as Saved[]; } catch { return []; } };
function keep(r: NonNullable<typeof result>, sent: boolean) {
  const list = saved();
  const last = list[0];
  if (last && last.at === r.at) last.sent = last.sent || sent; else list.unshift({ at: r.at, speed: r.speed, sustained: r.sustained, seconds: r.seconds, gpu: r.gpu, sent });
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, 50))); } catch { /* storage full or blocked: nothing kept */ }
  summary();
}

function summary() {
  const el = $('summary'), list = saved();
  if (!list.length) { el.innerHTML = '<p class="muted small">No test has been run in this browser yet.</p>'; return; }
  const esc = (x: string) => x.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  el.innerHTML = `<div class="table-wrap"><table><thead><tr><th>Date</th><th class="num">First minute</th><th class="num">Last minute</th><th class="num">Length</th><th>Sent</th></tr></thead><tbody>${list.map(r =>
    `<tr><td>${new Date(r.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}<br><span class="muted small">${esc(r.gpu)}</span></td><td class="num">${fmt(r.speed)}×</td><td class="num">${fmt(r.sustained)}×</td><td class="num">${Math.round(r.seconds)} s</td><td>${r.sent ? 'Yes' : 'No'}</td></tr>`).join('')}</tbody></table></div>
    <p class="small"><button data-a="forget">Delete these results from this browser</button></p>`;
  el.querySelector<HTMLButtonElement>('[data-a="forget"]')!.onclick = () => { localStorage.removeItem(KEY); summary(); };
}

btn('start').addEventListener('click', () => void start());
btn('send').addEventListener('click', () => void send());
btn('copy').addEventListener('click', copy);
summary();
