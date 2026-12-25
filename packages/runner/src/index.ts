// The runner: asks for consent, then leases small batches of work, runs them in the sandbox
// within the cap, and returns the results. SPEC.md §4.3 and §11.
//
// Rules enforced here (CLAUDE.md): nothing runs without an explicit yes; the meter is visible
// whenever work may run; work stops while the tab is hidden. Which devices lend and how much (computers
// plugged in or on battery, phones and tablets, mobile data) follows the site's DevicePolicy (SPEC §11).

import {
  capOf, fitsDevice, leaseRateKey, mayRun, parseAudioRef, taskInfo,
  type Backend, type Decision, type DevicePolicy, type JobSpec, type LeaseRequest, type LeaseResponse, type SubmitRequest, type SubmitResponse
} from '@pagewatt/spec';
import { AUDIO_RATE } from '@pagewatt/recipes';
import { detectDevice, type Device } from './device.ts';
import { watchPower, type Power } from './power.ts';
import { Sandbox } from './sandbox.ts';
import type { Mirror, SandboxInput } from './protocol.ts';
import { UI, type JobSummary } from './ui.ts';
import type { BannerConfig } from './style.ts';
import { emit, hasCookie, modeOf, writeChoice, type LendState } from './lend.ts';
import { EXTENSION_IDS, findExtension, type Extension } from './extension.ts';
import { freedText, wipe, type WipeResult } from './wipe.ts';
export { wipe, isOurs, freedText, type WipeResult, type WipeEnv } from './wipe.ts';

export interface RunnerOptions {
  /** Public site id, from the snippet's data-site. */
  site: string;
  /** Platform API base, e.g. https://api.pagewatt.com */
  api: string;
  /** Name shown in the banner (defaults to the page's host name). */
  siteName?: string;
  /** Usage cap in percent. CPU work is capped at 30 (SPEC §11). */
  cap?: number;
  /** Contributor impact page, e.g. https://impact.pagewatt.com */
  impact?: string;
  /** Where the meter is drawn. Default: the floating meter. The overnight app draws its own. */
  view?: RunnerView;
  /**
   * Conditions besides consent and a visible tab, checked before and during work: return a reason to
   * wait (e.g. "Waiting for the charger"), or null when work may run. Call recheck() when they change.
   */
  gate?: () => string | null;
  /** Words after "N tasks done" (default "for this site"). */
  doneLabel?: string;
  /** Count this page view as a visit on the impact page (default true; the overnight app is not a page read). */
  countVisit?: boolean;
  /** Private fleet (SPEC §6.5): set only by the dashboard and the overnight app, never on public sites. */
  fleet?: FleetHooks;
  /** Internal mirrors for models and the runtime (self-hosted, air-gapped). Files are still hash-checked. */
  mirror?: Mirror;
  /** Banner look and wording options (snippet data-* attributes, validated). */
  banner?: BannerConfig;
  /** This device accepts large models (up to 5 GB): overnight mode and private fleets, never a site's banner by default. */
  largeModels?: boolean;
  /**
   * Which devices lend and how much: computers plugged in or on battery, phones and tablets, mobile data
   * (snippet data-* attributes, parsePolicy). Unset (apps with their own rules: overnight, fleets): no
   * device rules, and the banner never asks on a phone or tablet.
   */
  devices?: DevicePolicy;
  /** Browser extension ids to look for (default: the published ones). */
  extensions?: string[];
  /** Loads the "Manage downloads" panel (manage-ui.ts) when the visitor asks: runner.js imports cdn.pagewatt.com/manage.js. */
  manage?: () => Promise<{ openManager(o: { host?: string; wipe?: () => Promise<unknown>; theme?: 'light' | 'dark' | 'auto' }): Promise<void> }>;
}

/**
 * How a fleet device talks to its organization's queue. The fleet code (keys, decryption, intranet
 * fetches) lives in @pagewatt/fleet and is loaded only by the pages that enroll a device.
 */
export interface FleetHooks {
  /** Lease and submit paths, e.g. /v1/fleet/lease. */
  paths: { lease: string; submit: string };
  /** Headers proving membership (the short-lived fleet token). */
  headers(): Promise<Record<string, string>>;
  /** A leased input → what the sandbox runs (decrypted text, or a data: URL for media). */
  input(job: JobSpec, input: string): Promise<string>;
  /** A result → what is submitted (encrypted, or posted to the organization's own endpoint). */
  output(job: JobSpec, taskId: string, output: unknown): Promise<unknown>;
  /** Called before work of another privacy level runs: forget every private input and key in memory. */
  clear(): void;
}

/** The meter's controls. limit: the visitor's own limit, from 0% (paused) to the site's cap (max). */
export interface MeterHandlers {
  pause: () => void; resume: () => void; stop: () => void;
  limit?: { max: number; value: number; set: (percent: number) => void };
  /** The visitor's own device choices (phones, tablets and laptops): only while charging, only on Wi-Fi. */
  prefs?: { charging?: Toggle; wifi?: Toggle };
}
export interface Toggle { value: boolean; set: (on: boolean) => void }

/** What the runner shows while consent is on. */
export interface RunnerView {
  showMeter(handlers: MeterHandlers, impactUrl?: string): void;
  /** use: a few characters for a small meter: "24%" (measured share of the time spent computing), "paused"… */
  setStatus(status: string, detail: string, active: boolean, fraction?: number, use?: string): void;
  hide(): void;
  /** Shows a limit changed in another tab of the same site. */
  setLimit?(value: number): void;
}

type Build = { model: string; dtype: JobSpec['model']['dtype']; bytes: JobSpec['model']['bytes'] };
interface SiteJob extends Build { id: string; name: string; task: string; preset?: string; tasks: number; done: number; alternates?: Build[];
  /** "computers": the job leaves phones and tablets out. */
  devices?: 'computers';
  /** Set when the work belongs to another site (PageWatt's own website helping its demo sites): that site's host name. */
  for?: string }
/** Work the site's idle capacity may go to: other sites' jobs (exchange) or buyers' jobs (market). */
interface OtherWork { kind: 'exchange' | 'market' | 'math'; task: string; preset?: string; model: string; dtype: JobSpec['model']['dtype']; bytes: JobSpec['model']['bytes']; devices?: 'computers' }
export type Scope = 'own' | 'exchange' | 'platform' | 'market' | 'math';

/** Stored consent: "yes:own,exchange" (what the visitor was told about), or legacy "yes" (own only). Unknown scopes are ignored. */
const SCOPES: readonly Scope[] = ['own', 'exchange', 'platform', 'market', 'math'];
const consentScope = (answer: string | null): Set<Scope> | null =>
  answer === 'yes' ? new Set(['own']) : answer?.startsWith('yes:') ? new Set(answer.slice(4).split(',').filter((k): k is Scope => (SCOPES as string[]).includes(k))) : null;

/**
 * A lease is ~5 s of work; it runs in about 4 sandbox calls, so pause, hidden tab and the cap
 * take effect within a second or two.
 */
const MAX_CHUNK = 8;
/**
 * Smooth pages (SPEC §11). On phones and most laptops the GPU that runs the work also draws the page, and a long
 * burst of work during a scroll makes the page freeze, then jump. Each call to the GPU is therefore sized from the
 * measured speed to last about BURST_MS (BURST_IDLE_MS on computers while the reader is not interacting), then the
 * cap's rest follows. A task too long to fit in a short burst (a transcription window, a generated text) waits until
 * the reader has not scrolled, touched or typed for QUIET_AFTER_INPUT_MS.
 */
const BURST_MS = 30, BURST_IDLE_MS = 80;
const QUIET_AFTER_INPUT_MS = 1500;
/**
 * A task that takes longer than this (seconds of work, like the platform's lease) is stopped, and the
 * model's rate is recorded as that slow: the platform then never gives this device that model again
 * (whisper-large-v3-turbo on an integrated GPU did not finish one 30 s window in 6 minutes).
 */
const SLOW_TASK_SECONDS = 180;
const STORE = 'pagewatt:';
/** A line of the banner about this device's battery and mobile data (ui.ts Words.rule). */
export type DeviceRule = [key: 'battery' | 'batteryOff' | 'mobileBattery' | 'mobileCharging' | 'mobileData' | 'mobileDataOff', values: Record<string, number>];
const DECLINE_DAYS = 30;

/** After a wipe, nothing is written again on this page (work in flight can't re-create keys). */
let wiped = false;
const store = {
  get: (k: string) => { try { return localStorage.getItem(STORE + k); } catch { return null; } },
  set: (k: string, v: string) => { if (wiped) return; try { localStorage.setItem(STORE + k, v); } catch { /* private mode */ } }
};

/** Models this browser has downloaded and verified (kept in its cache): big models may go past the download budget. */
const cachedModels = (): string[] => { try { return JSON.parse(store.get('cached') ?? '[]').slice(-20); } catch { return []; } };
const rememberCached = (id: string) => { const l = cachedModels().filter(x => x !== id); l.push(id); store.set('cached', JSON.stringify(l.slice(-20))); };

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

/** A random local key: the only contributor identity. Not tied to any personal data. */
function contributorKey(): string {
  let k = store.get('key');
  if (!k || !/^[A-Za-z0-9_-]{16,64}$/.test(k)) {
    const b = crypto.getRandomValues(new Uint8Array(18));
    k = btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_');
    store.set('key', k);
  }
  return k;
}

/** Words for the banner: what the site's jobs produce. */
export function describeJob(j: { task: string; preset?: string }): string {
  if (j.preset === 'embed') return 'a search index';
  if (j.preset === 'transcribe') return 'transcripts of its audio';
  if (j.preset === 'translate') return 'draft translations';
  if (j.preset === 'generate') return 'AI-written summaries, labels or fields';
  const words: Record<string, string> = {
    'image-to-text': 'image descriptions (alt text)', 'image-classification': 'image labels', 'object-detection': 'object labels for images',
    'text-classification': 'text labels', 'zero-shot-classification': 'topic labels', 'summarization': 'summaries',
    'feature-extraction': 'a search index', 'automatic-speech-recognition': 'transcripts of its audio', 'translation': 'draft translations',
    'linear-score': 'encrypted scores (your browser computes on data it cannot read)'
  };
  return words[j.task] ?? j.task.replace(/-/g, ' ');
}

export class Runner {
  private ui: UI;
  private view: RunnerView;
  /** The listener for limits set in other tabs is added once. */
  private syncing = false;
  private sandbox: Sandbox | null = null;
  private device!: Device;
  private key = contributorKey();
  private paused = false;
  private stopped = false;
  private wake = new AbortController();
  private done = Number(store.get('done') ?? 0);
  private cap: number;
  /** The visitor's own limit for this site, in percent (0 = paused), or null: the site's cap. Set in the meter. */
  private limit: number | null = !store.get('limit') ? null : Math.max(0, Math.min(100, Number(store.get('limit')) || 0));

  /** The site's device rules, the battery and network readings, the extension's cap and the heat guard's share. */
  private policy: DevicePolicy | null;
  private power: Power | null = null;
  private extCap = 100;
  private heat = 1;
  /** Until when work waits because the reader is scrolling or touching the page (performance.now() time). */
  private inputUntil = 0;
  private watchingInput = false;

  /** Listens (passively) for scrolling and touches, so that work never competes with them for the GPU. */
  private watchInput() {
    if (this.watchingInput || typeof addEventListener !== 'function') return;
    this.watchingInput = true;
    const busy = () => { this.inputUntil = performance.now() + QUIET_AFTER_INPUT_MS; };
    for (const type of ['scroll', 'wheel', 'touchstart', 'touchmove', 'pointerdown', 'keydown']) addEventListener(type, busy, { passive: true, capture: true });
  }

  private get interacting() { return performance.now() < this.inputUntil; }

  /** Waits while the reader interacts with the page. */
  private async quiet() {
    while (this.canWork && this.interacting) await sleep(Math.max(50, this.inputUntil - performance.now()));
  }

  /**
   * How many tasks the next GPU call takes: as many as fit in one short burst at the measured speed (tasks per busy
   * second), at least one. Returns 0 when one task is too long for a short burst while the reader interacts.
   */
  private burst(rateKey: string, left: number): number {
    const rate = (JSON.parse(store.get('rates') ?? '{}') as Record<string, number>)[rateKey];
    const ms = this.device.mobile || this.interacting ? BURST_MS : BURST_IDLE_MS;
    if (!rate) return this.interacting ? 0 : 1; // unknown speed: one task, while the reader is still
    const n = Math.floor(rate * ms / 1000);
    if (n < 1) return this.interacting ? 0 : 1;
    return Math.min(n, MAX_CHUNK, left);
  }

  constructor(private opt: RunnerOptions) {
    this.policy = opt.devices ?? null;
    this.cap = Math.min(100, Math.max(5, opt.devices?.caps.plugged ?? opt.cap ?? 30));
    this.ui = new UI(opt.banner);
    this.view = opt.view ?? this.ui;
    this.ui.onWipe = () => { if (this.ui.confirmWipe()) void this.wipe().then(r => this.ui.wiped(freedText(r))); };
    const m = opt.manage;
    if (m) this.ui.onManage = () => void m().then(x => x.openManager({ wipe: () => this.wipe(), theme: opt.banner?.theme }), () => this.ui.onWipe?.());
  }

  /** Stops all work and removes everything PageWatt stored for this site (PageWatt.wipe()). */
  async wipe(): Promise<WipeResult> {
    this.stopped = true;
    this.sandbox?.kill('stopped');
    this.sandbox = null;
    this.wake.abort();
    this.view.hide();
    const was = this.lending;
    this.lending = false;
    wiped = true;
    // Also forget this key's stats on the server (no personal data there, but the visitor asked for everything).
    fetch(`${this.opt.api}/v1/contributors/${encodeURIComponent(this.key)}`, { method: 'DELETE', credentials: 'omit', keepalive: true }).catch(() => {});
    const r = await wipe();
    if (was) emit(document, 'stop', this.lendState());
    return r;
  }

  private lending = false;
  /** What the site sees (window.PageWatt.state()): the visitor's choice, and whether work runs now. */
  lendState(): LendState {
    const since = Number(store.get('since')) || null;
    return { lending: this.lending, since: this.lending ? since : null, mode: !this.lending ? 'off' : modeOf(this.state) };
  }
  /** Records the choice in the site's cookie and html class; fires pagewatt:lend / pagewatt:stop on change. */
  private setLending(on: boolean, quiet = false) {
    if (on && !store.get('since')) store.set('since', String(Date.now()));
    if (!on) store.set('since', '');
    const changed = on !== this.lending || on !== hasCookie(document.cookie);
    this.lending = on;
    if (changed) writeChoice(document, on, location.protocol === 'https:');
    if (!quiet && changed) emit(document, on ? 'lend' : 'stop', this.lendState());
  }

  private doneText(n: number) { return `${n} tasks done${this.opt.doneLabel === '' ? '' : ' ' + (this.opt.doneLabel ?? 'for this site')}${this.global ? ', allowed by your extension' : ''}`; }

  /** The browser extension, if installed, and whether this page lends because of its choice (no consent is stored for the site then). */
  private ext: Extension | null = null;
  private global = false;

  /**
   * Shows the banner again, even after "No thanks" or Stop: what a "Lend compute" link on the page does
   * (class pagewatt-lend, or window.PageWatt.ask()). Lending already in progress just shows its meter.
   */
  async ask() {
    if (this.lendState().lending && !this.stopped) return;
    if (store.get('consent')?.startsWith('no:')) store.set('consent', '');
    this.stopped = false;
    await this.init();
  }

  /** Shows the banner if there is work for this device and the visitor hasn't answered yet. */
  async init() {
    await this.prepareDevice();
    // Phones and tablets lend only on sites with device rules that allow them, and only with WebGPU (no CPU fallback: heat).
    const capable = this.device.backends.length > 0 && (!this.device.mobile || (this.policy !== null && this.policy.mobile !== 'off'));
    // Before any network call: a visitor who chose to lend on a capable device keeps the deal.
    this.setLending(capable && !!(consentScope(store.get('consent')) || store.get('global')), true);
    emit(document, 'ready', this.lendState());
    if (!capable) return; // a device that can't lend (or that the site leaves out) doesn't count as lending
    // Before 25 Dec 2026, Stop stored a refusal dated in the far future ("never ask again"): it now counts as from today.
    if (store.get('consent')?.startsWith('no:') && Number(store.get('consent')!.slice(3)) > Date.now()) store.set('consent', `no:${Date.now()}`);
    // A reader who said no makes no request to the platform, except one a day to learn whether the site's owner
    // asked every reader again (consentReset).
    const declined = (a: string | null) => !!a?.startsWith('no:') && Date.now() - Number(a.slice(3)) < DECLINE_DAYS * 864e5;
    if (declined(store.get('consent')) && Date.now() - (Number(store.get('resetChecked')) || 0) < 864e5) return;
    const { jobs, elsewhere, consentReset } = await this.siteJobs().catch(() => ({ jobs: [] as SiteJob[], elsewhere: [] as OtherWork[], consentReset: 0 }));
    store.set('resetChecked', String(Date.now()));
    // The owner asked every reader again: an answer given before that is forgotten, as on a first visit.
    if (consentReset && (Number(store.get('answered')) || 0) < consentReset && store.get('consent')) {
      store.set('consent', ''); store.set('answered', '');
      this.setLending(false);
    }
    const answer = store.get('consent');
    if (declined(answer)) return;
    const fitting = [...this.fitting(jobs), ...this.fitting(elsewhere.map(e => ({ ...e, id: '', name: e.kind, tasks: 1, done: 0 })))];
    if (fitting.length === 0) return; // nothing this device could do: don't ask
    // The visitor must have been told about every kind of work that may run.
    const needed = new Set<Scope>(['own', 'platform', ...elsewhere.filter(e => fitting.some(f => f.job.model === e.model)).map(e => e.kind)]);
    const given = consentScope(answer);
    this.ext = await findExtension(this.opt.extensions ?? EXTENSION_IDS);
    if (given && [...needed].every(k => given.has(k))) { this.scope = given; return this.start(); }
    const mode = this.ext?.choice.mode;
    // The extension's choice for every site. A "no" given on this site stays a no.
    if (mode === 'all' && !answer?.startsWith('no:')) {
      const may = this.ext!.choice.scope;
      if (!this.fitting(jobs).length && !elsewhere.some(e => may.includes(e.kind))) return;
      this.follow();
      this.ext!.onChange = () => this.follow();
      return this.start();
    }
    store.set('global', '');
    if (!given) this.setLending(false);
    if (mode === 'never') return;
    const backend = fitting[0]!.backend;
    const mb = (f: { job: { bytes: JobSpec['model']['bytes'] }; backend: Backend }) => Math.round((f.job.bytes[f.backend] ?? 0) / 1e6);
    const own = this.fitting(jobs);
    const summary: JobSummary[] = own.map(f => ({ what: describeJob(f.job), model: f.job.model, downloadMB: mb(f), ...(f.job.for ? { for: f.job.for } : {}) }));
    const other = fitting.slice(own.length);
    const extra = { exchange: needed.has('exchange'), market: needed.has('market'), math: needed.has('math'), models: [...new Set(other.map(f => f.job.model))], downloadMB: Math.max(0, ...other.map(mb)) };
    const first = this.policy ? (this.device.mobile ? this.cap : Math.min(this.policy.caps.plugged, this.extCap)) : this.capFor(backend);
    const yes = await this.ui.askConsent(this.opt.siteName ?? location.hostname, backend === 'webgpu' ? 'GPU' : 'CPU', backend === 'wasm' ? Math.min(first, 30) : first, summary, extra, { rules: this.deviceRules(), mobile: this.device.mobile });
    this.answer(yes ? `yes:${[...needed].join(',')}` : `no:${Date.now()}`);
    if (yes) { this.scope = needed; void this.start(); } else { this.setLending(false); this.ui.hide(); }
  }

  /** Applies the extension's choice; when it is withdrawn, work stops at once (nothing is recorded for the site). */
  private follow() {
    const c = this.ext!.choice;
    this.global = c.mode === 'all';
    store.set('global', this.global ? '1' : '');
    if (!this.global) return this.halt();
    this.scope = new Set(SCOPES.filter(k => c.scope.includes(k)));
    this.extCap = c.cap;
    this.cap = Math.min(this.opt.cap ?? 30, c.cap);
    this.applyDevice();
  }

  /** Detects the device once and, on sites with device rules, starts watching its battery and network. */
  private async prepareDevice() {
    if (this.device) return;
    const d = { ...(await detectDevice()), largeModels: this.opt.largeModels === true };
    if (d.mobile && this.policy) d.backends = d.backends.filter(b => b === 'webgpu');
    this.device = d;
    if (this.policy) {
      this.power = await watchPower(d.mobile ? 'mobile' : 'desktop', () => { this.applyDevice(); this.recheck(); });
      this.applyDevice();
    }
  }

  /** The visitor's own device choices (meter), kept for this site. */
  private get prefs() { return { chargingOnly: store.get('chargingOnly') === '1', wifiOnly: store.get('wifiOnly') === '1' }; }
  private decision(): Decision | null { return this.policy && this.power ? mayRun(this.policy, this.power.read(), this.prefs) : null; }
  /** Applies the device rules' cap and download budget for the current battery and network. */
  private applyDevice() {
    const d = this.decision();
    if (!d || !this.policy || !this.power) return;
    this.cap = Math.min(capOf(this.policy, this.power.read()), this.extCap);
    if (d.ok) this.device.downloadBudgetMB = d.budgetMB;
  }
  /** Why work waits now: the app's gate, then the device rules (battery, charger, mobile data). */
  private waitReason(): string | null {
    const g = this.opt.gate?.();
    if (g) return g;
    const d = this.decision();
    return d && !d.ok ? d.reason : null;
  }

  /** What the banner says about this device: the battery and mobile-data rules that apply to it. */
  private deviceRules(): DeviceRule[] {
    const p = this.policy, now = this.power?.read();
    if (!p || !now) return [];
    if (this.device.mobile) return [
      p.mobile === 'charging' ? ['mobileCharging', {}] : ['mobileBattery', { level: p.minBattery.mobile }],
      p.mobileData ? ['mobileData', { mb: p.mobileDataMB }] : ['mobileDataOff', {}]];
    // A computer with a battery (a laptop): on battery now, or not full. Desktops report charging at 100%.
    const laptop = now.charging === false || (now.level !== null && now.level < 100);
    if (!laptop) return [];
    return [p.battery ? ['battery', { cap: Math.min(p.caps.battery, this.extCap), level: p.minBattery.desktop }] : ['batteryOff', {}]];
  }

  /** Whether this page view has been counted on the impact page yet. */
  private visited = false;
  /** Kinds of work this visitor agreed to. */
  private scope = new Set<Scope>(['own']);

  private capFor(b: Backend) {
    const cap = Math.min(b === 'wasm' ? Math.min(this.cap, 30) : this.cap, this.limit ?? 100);
    return this.heat < 1 ? Math.max(1, Math.round(cap * this.heat)) : cap;
  }
  /** The most the visitor's limit can be set to: the site's cap (the CPU fallback is held at 30% whatever the setting). */
  private get maxLimit() { return this.cap; }

  /** Stores the reader's answer and when it was given (a site's "ask every reader again" forgets older answers). */
  private answer(value: string) { store.set('consent', value); store.set('answered', String(Date.now())); }

  private async siteJobs(): Promise<{ jobs: SiteJob[]; elsewhere: OtherWork[]; consentReset: number }> {
    const r = await fetch(`${this.opt.api}/v1/sites/${encodeURIComponent(this.opt.site)}/info`, { credentials: 'omit' });
    if (!r.ok) throw new Error(`info ${r.status}`);
    const data = await r.json() as { jobs: SiteJob[]; elsewhere?: OtherWork[]; consentReset?: number };
    return { jobs: data.jobs, elsewhere: data.elsewhere ?? [], consentReset: data.consentReset ?? 0 };
  }

  private fitting(jobs: SiteJob[]) {
    const out: Array<{ job: SiteJob; backend: Backend }> = [];
    for (const job of jobs) {
      if (job.done >= job.tasks) continue;
      if (job.task === 'linear-score' && !this.device.fhe) continue; // encrypted job: this browser can't run the FHE runtime
      if (job.devices === 'computers' && this.device.mobile) continue; // the job leaves phones and tablets out
      for (const backend of this.device.backends) {
        this.device.cachedModels = cachedModels();
        // Any model of the job's ladder that fits will do: the platform picks which (SPEC §10.4).
        const fits = [job, ...(job.alternates ?? [])].some(m => fitsDevice({ model: { id: m.model, dtype: m.dtype, bytes: m.bytes } } as JobSpec, backend, this.device).ok);
        if (fits) { out.push({ job, backend }); break; }
      }
    }
    return out;
  }

  /**
   * Starts working (after consent). Also callable from the page: PageWatt.start(). An app with its own
   * opt-in screen passes the kinds of work it told the contributor about.
   */
  async start(scope?: Scope[]) {
    if (scope) this.answer(`yes:${scope.join(',')}`);
    const given = consentScope(store.get('consent'));
    if (this.global) { /* the scope is the extension's */ } else if (given) this.scope = given; else this.answer(`yes:${[...this.scope].join(',')}`);
    this.stopped = false;
    await this.prepareDevice();
    this.setLending(true);
    // Ask the browser to keep downloaded models (no prompt in Chrome, Edge or Safari; Firefox would ask, so not there).
    if (!/Firefox\//.test(navigator.userAgent)) void navigator.storage?.persist?.().catch(() => false);
    const toggle = (key: 'chargingOnly' | 'wifiOnly'): Toggle => ({
      value: store.get(key) === '1',
      set: on => { store.set(key, on ? '1' : ''); this.applyDevice(); this.recheck(); }
    });
    const now = this.power?.read();
    const prefs = !now ? undefined : {
      ...(this.device.mobile || now.charging === false || (now.level !== null && now.level < 100) ? { charging: toggle('chargingOnly') } : {}),
      ...(this.device.mobile || now.network !== null ? { wifi: toggle('wifiOnly') } : {})
    };
    this.view.showMeter({
      pause: () => { this.paused = true; this.sandbox?.kill('paused'); this.sandbox = null; this.status('paused', 'Paused', 'Press Resume to continue.', false); },
      resume: () => { this.paused = false; this.wake.abort(); },
      stop: () => this.stop(),
      limit: {
        max: this.maxLimit, value: Math.min(this.limit ?? this.maxLimit, this.maxLimit),
        set: v => {
          this.limit = v >= this.maxLimit ? null : Math.max(0, Math.round(v));
          store.set('limit', this.limit === null ? '' : String(this.limit)); // '' reads back as no limit
          if (this.limit === 0) { this.sandbox?.kill('paused'); this.sandbox = null; }
          this.wake.abort();
        }
      },
      prefs
    }, this.opt.impact ? `${this.opt.impact}/#k=${encodeURIComponent(this.key)}` : undefined);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') this.wake.abort(); });
    // A limit changed in another tab of the same site applies here at once (sites cannot share it: each has its own storage).
    if (!this.syncing) window.addEventListener('storage', (e: StorageEvent) => {
      if (e.key !== STORE + 'limit' || this.stopped) return;
      this.limit = !e.newValue ? null : Math.max(0, Math.min(100, Number(e.newValue) || 0));
      this.view.setLimit?.(Math.min(this.limit ?? this.maxLimit, this.maxLimit));
      if (this.limit === 0) { this.sandbox?.kill('paused'); this.sandbox = null; }
      this.wake.abort();
    });
    this.syncing = true;
    void this.loop();
  }

  /** Stops everything at once and remembers the choice like "No thanks": the banner asks again after DECLINE_DAYS,
   *  and a "Lend compute" link on the page (ask()) reopens it at any time. */
  stop() {
    this.answer(`no:${Date.now()}`);
    store.set('global', '');
    this.global = false;
    this.halt();
  }
  private halt() {
    if (this.ext) this.ext.onChange = () => {};
    this.stopped = true;
    this.sandbox?.kill('stopped');
    this.sandbox = null;
    this.wake.abort();
    this.view.hide();
    this.setLending(false);
  }

  /** The gate's conditions changed: stop at once if they fail, or carry on if they pass again. */
  recheck() {
    if (this.waitReason()) { this.sandbox?.kill('waiting'); this.sandbox = null; }
    this.wake.abort();
  }

  private state = '';
  /** Measured use: time computing over the whole time of the last round (work, rest, network), and when that round began. */
  private use?: number;
  private round = { at: 0, busy: 0 };
  private status(state: string, text: string, detail: string, active: boolean, fraction?: number) {
    this.state = state;
    if (this.lending) document.dispatchEvent(new CustomEvent('pagewatt:status', { detail: this.lendState() }));
    const n = fraction ?? this.use;
    this.view.setStatus(text, detail, active, fraction, state === 'loading' ? (fraction === undefined ? '…' : `↓ ${Math.round(fraction * 100)}%`)
      : state === 'working' || state === 'resting' ? (n === undefined ? '…' : `${Math.round(n * 100)}%`) : state === 'error' ? 'error' : state === 'paused' ? 'paused' : 'idle');
  }
  private get canWork() { return !this.stopped && !this.paused && this.limit !== 0 && document.visibilityState === 'visible' && !this.waitReason(); }

  private async idle(ms: number) {
    this.round.busy = 0; // a wait is not part of a round
    this.wake = new AbortController();
    await sleep(ms, this.wake.signal);
  }

  private async loop() {
    let failures = 0;
    while (!this.stopped) {
      if (this.paused) { await this.idle(3600_000); continue; }
      if (this.limit === 0) { this.status('paused', 'Paused', 'Your limit is set to 0%. Raise it to continue.', false); await this.idle(3600_000); continue; }
      if (document.visibilityState !== 'visible') {
        this.status('hidden', 'Paused while this tab is hidden', this.doneText(this.done), false);
        await this.idle(3600_000);
        continue;
      }
      const wait = this.waitReason();
      if (wait) {
        this.status('gated', wait, this.doneText(this.done), false);
        await this.idle(3600_000); // recheck() wakes it
        continue;
      }
      try {
        const lease = await this.api<LeaseResponse>(this.opt.fleet?.paths.lease ?? '/v1/lease', this.leaseRequest());
        if (lease.lease === null) {
          this.status('waiting', 'Nothing to do right now', `${this.doneText(this.done)}. Checking again soon.`, false);
          await this.idle(Math.min(lease.retryAfter, 300) * 1000);
          continue;
        }
        await this.work(lease);
        failures = 0;
      } catch (e) {
        if (this.stopped || this.paused || this.waitReason()) continue;
        failures++;
        this.status('error', 'Having trouble', String((e as Error).message ?? e).slice(0, 120), false);
        await this.idle(Math.min(300, 10 * 2 ** failures) * 1000);
      }
    }
  }

  private leaseRequest(): LeaseRequest {
    return {
      site: this.opt.site, contributor: this.key,
      device: { backends: this.device.backends, mobile: this.device.mobile, cap: Math.max(1, Math.round(this.cap * this.heat)), downloadBudgetMB: this.device.downloadBudgetMB, memoryGB: this.device.memoryGB, shaderF16: this.device.shaderF16, fhe: this.device.fhe, cachedModels: cachedModels(), gpuMaxBufferMB: this.device.gpuMaxBufferMB, crossOriginIsolated: this.device.crossOriginIsolated, largeModels: this.device.largeModels },
      rates: JSON.parse(store.get('rates') ?? '{}'),
      accept: [...this.scope].filter((k): k is 'exchange' | 'platform' | 'market' | 'math' => k !== 'own')
    };
  }

  /** Privacy level of the last lease: a fleet device never mixes contexts (SPEC §6.5). */
  private lastLevel = '';

  /** The local contributor key (fleet tokens are bound to it). */
  get contributor() { return this.key; }

  private async work(lease: Extract<LeaseResponse, { lease: string }>) {
    const { job, backend, tasks } = lease;
    const level = job.privacy ?? 'open';
    if (this.lastLevel && level !== this.lastLevel) { this.opt.fleet?.clear(); this.lastFile = null; this.sandbox?.kill('context change'); this.sandbox = null; }
    this.lastLevel = level;
    const where = backend === 'webgpu' ? 'GPU' : 'CPU';
    const cap = this.capFor(backend);
    if (!this.sandbox?.alive) this.sandbox = new Sandbox(this.ext?.files());
    const sandbox = this.sandbox;
    sandbox.onProgress = (loaded, total) =>
      this.status('loading', 'Downloading the AI model', `${Math.round(loaded / 1e6)} of ${Math.round(total / 1e6)} MB, once (then cached)`, true, total ? loaded / total : undefined);
    this.status('loading', 'Preparing the AI model', job.model.id, true);
    await sandbox.load(job, backend, this.opt.mirror, job.runtime === 'fhe' ? await this.fheKey(job, lease.site ?? this.opt.site) : undefined);
    rememberCached(job.model.id);

    const results: SubmitRequest['results'] = [];
    let busy = 0;
    const rateKey = leaseRateKey(job.model.sha256, backend);
    this.watchInput();
    for (let i = 0; i < tasks.length;) {
      if (!this.canWork || Date.now() > lease.expires - 15_000) break;
      // Short bursts keep the page smooth (see BURST_MS); a task too long for one waits for the reader to pause.
      const size = this.burst(rateKey, tasks.length - i);
      if (!size) { await this.quiet(); continue; }
      const chunk = tasks.slice(i, i + size);
      i += size;
      const doing = level === 'private-fleet' ? `Private work for your organization: ${describeJob(job)}` : lease.mode === 'exchange' ? `Helping another site: ${describeJob(job)}`
        : lease.mode === 'market' ? `Working for a buyer: ${describeJob(job)}` : lease.mode === 'math' ? 'Donated to math research: testing possible factors of Mersenne numbers for GIMPS' : `Working: ${describeJob(job)}`;
      const note = lease.mode === 'exchange' ? ' · earns this site credits' : lease.mode === 'market' ? ' · this site may be paid' : lease.mode === 'math' ? ' · nobody is paid' : '';
      this.status('working', doing, `Up to ${cap}% of your ${where}${note} · ${this.done} tasks done`, true);
      const inputs = await Promise.all(chunk.map(t => this.prepare(job, t.input)));
      if (this.burst(rateKey, size) === 0) await this.quiet(); // the reader started scrolling while inputs were prepared
      if (!this.canWork || Date.now() > lease.expires - 15_000) break;
      const t0 = performance.now();
      if (this.round.busy) this.use = this.round.busy * 1000 / (t0 - this.round.at);
      this.round = { at: t0, busy: 0 };
      const limit = SLOW_TASK_SECONDS * chunk.length;
      const timer = setTimeout(() => sandbox.kill(`too slow: no result after ${limit} s`), limit * 1000);
      const r = await sandbox.run(inputs).catch(e => {
        const s = (performance.now() - t0) / 1000;
        if (s >= limit) this.learnRate(rateKey, chunk.length / s);
        throw e;
      }).finally(() => clearTimeout(timer));
      busy += r.busySeconds;
      this.round.busy = r.busySeconds;
      const fleet = this.opt.fleet;
      for (const [k, o] of r.outcomes.entries()) {
        const id = chunk[k]!.id;
        if (!('output' in o)) { results.push({ id, error: o.error }); continue; }
        results.push({ id, output: fleet && level === 'private-fleet' ? await fleet.output(job, id, o.output) : o.output });
      }
      this.learnRate(rateKey, chunk.length / Math.max(r.busySeconds, 0.001));
      if (this.device.mobile && r.busySeconds > 0.01) await this.heatGuard(rateKey, chunk.length / r.busySeconds);
      // The cap: rest so that work is at most cap% of the time.
      if (this.canWork) {
        this.status('resting', `Resting (${cap}% cap)`, this.doneText(this.done + results.length), false);
        await sleep(r.busySeconds * 1000 * (100 - cap) / cap);
      }
    }
    if (results.length === 0 && this.stopped) return;
    const s = await this.api<SubmitResponse>(this.opt.fleet?.paths.submit ?? '/v1/submit', { site: lease.site ?? this.opt.site, lease: lease.lease, contributor: this.key, busySeconds: busy, visit: !this.visited && this.opt.countVisit !== false, results } satisfies SubmitRequest);
    this.visited = true;
    this.done += s.accepted;
    store.set('done', String(this.done));
    // What this browser worked on, for "Manage downloads" (manage.ts JobRecord): the 50 most recent jobs.
    let jobs: any = {};
    try { jobs = JSON.parse(store.get('jobs') ?? '{}'); } catch { /* corrupted: start again */ }
    const k = `${lease.site ?? this.opt.site}|${job.name}`;
    jobs[k] = { n: job.name, k: job.preset ?? job.task, m: level === 'private-fleet' ? 'fleet' : lease.mode ?? 'own', d: (jobs[k]?.d ?? 0) + s.accepted, t: Date.now(), i: job.model.id, h: job.model.sha256, r: job.runtime, b: job.model.bytes[backend] ?? 0 };
    store.set('jobs', JSON.stringify(Object.fromEntries(Object.entries(jobs).sort((a: any, b: any) => b[1].t - a[1].t).slice(0, 50))));
  }

  /** Encrypted jobs: the evaluation key (rotation keys only, it can't decrypt), fetched once per job. The worker checks its sha256. */
  private fheKeys = new Map<string, Promise<string>>();
  private fheKey(job: JobSpec, site: string): Promise<string> {
    const sha = (job as unknown as { fhe: { eval_key_sha256: string } }).fhe.eval_key_sha256;
    let p = this.fheKeys.get(sha);
    if (!p) {
      p = fetch(`${this.opt.api}/v1/sites/${encodeURIComponent(site)}/fhe-keys/${sha}`, { credentials: 'omit' })
        .then(r => { if (!r.ok) throw new Error(`evaluation key ${r.status}`); return r.text(); });
      p.catch(() => this.fheKeys.delete(sha));
      this.fheKeys.set(sha, p);
    }
    return p;
  }

  /**
   * Phones and tablets report no temperature, so heat shows as the same work getting slower (the chip
   * throttles). 40% slower than the best speed of this page view: half the cap, down to a quarter; still slow
   * at a quarter: a two-minute pause. Back at speed: the cap comes back step by step.
   */
  private speed = new Map<string, { best: number; avg: number; calm: number }>();
  private async heatGuard(key: string, rate: number) {
    const m = this.speed.get(key) ?? { best: rate, avg: rate, calm: 0 };
    m.avg = m.avg * 0.7 + rate * 0.3;
    m.best = Math.max(m.best, m.avg);
    this.speed.set(key, m);
    if (m.calm > 0) { m.calm--; return; }
    if (m.avg < m.best / 1.4) {
      m.calm = 4;
      if (this.heat > 0.25) { this.heat /= 2; return; }
      this.status('gated', 'Paused to let the device cool down', this.doneText(this.done), false);
      await this.idle(120_000);
      m.avg = m.best;
    } else if (m.avg > m.best / 1.1 && this.heat < 1) { this.heat = Math.min(1, this.heat * 2); m.calm = 4; }
  }

  private learnRate(key: string, rate: number) {
    const rates = JSON.parse(store.get('rates') ?? '{}') as Record<string, number>;
    rates[key] = rates[key] ? rates[key]! * 0.7 + rate * 0.3 : rate;
    store.set('rates', JSON.stringify(rates));
  }

  /**
   * Audio inputs are public URLs, decoded here (workers have no audio decoder) to 16 kHz mono.
   * A window (#t=start,end) of a long file is fetched by byte range when the task names one
   * (MP3: only this window is downloaded); otherwise the file is decoded once and sliced.
   */
  private async prepare(job: JobSpec, input: string): Promise<SandboxInput> {
    if (this.opt.fleet && job.privacy === 'private-fleet') input = await this.opt.fleet.input(job, input);
    if (taskInfo(job).input !== 'audio') return input;
    const ref = parseAudioRef(input);
    const slice = (a: Float32Array) =>
      ref.start === undefined || ref.end === undefined ? a : a.subarray(Math.round(ref.start * AUDIO_RATE), Math.round(ref.end * AUDIO_RATE));
    if (ref.bytes) {
      const r = await fetch(ref.url, { credentials: 'omit', headers: { range: `bytes=${ref.bytes[0]}-${ref.bytes[1] ?? ''}` } });
      if (!r.ok) throw new Error(`audio download failed (${r.status})`);
      if (r.status === 206) return decodeAudio(await r.arrayBuffer());
      return slice(await this.wholeFile(ref.url, r)); // the server ignored the range: whole file
    }
    return slice(await this.wholeFile(ref.url));
  }

  /** The last whole audio file decoded on this page: consecutive windows of one episode reuse it. */
  private lastFile: { url: string; audio: Promise<Float32Array> } | null = null;
  private wholeFile(url: string, response?: Response): Promise<Float32Array> {
    if (this.lastFile?.url === url) return this.lastFile.audio;
    const audio = (async () => {
      const r = response ?? await fetch(url, { credentials: 'omit' });
      if (!r.ok) throw new Error(`audio download failed (${r.status})`);
      return decodeAudio(await r.arrayBuffer());
    })();
    this.lastFile = { url, audio };
    audio.catch(() => { if (this.lastFile?.audio === audio) this.lastFile = null; });
    return audio;
  }

  private async api<T>(path: string, body: unknown): Promise<T> {
    const r = await fetch(this.opt.api + path, {
      method: 'POST', credentials: 'omit', headers: { 'content-type': 'application/json', ...(await this.opt.fleet?.headers()) }, body: JSON.stringify(body)
    });
    if (!r.ok) throw new Error(`${path} ${r.status}`);
    return r.json() as Promise<T>;
  }
}

async function decodeAudio(buf: ArrayBuffer): Promise<Float32Array> {
  const ctx = new OfflineAudioContext(1, 1, AUDIO_RATE);
  return (await ctx.decodeAudioData(buf)).getChannelData(0);
}
