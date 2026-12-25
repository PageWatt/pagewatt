// Consent banner and meter. Everything a visitor sees is plain and honest: what runs, how much,
// how to stop. Shadow DOM keeps the site's styles out and ours in.
// Colors: light or dark from prefers-color-scheme (no theme switch: this runs on other people's
// sites). A site can match its theme with --pagewatt-bg, -text, -muted, -border, -accent, -on-accent,
// -link, -focus, -bar, -font and -radius on :root (documented in pagewatt.com/docs/consent/).

import { cssVars, type BannerConfig, type NoLabel, type YesLabel } from './style.ts';
import type { DeviceRule, MeterHandlers, Toggle } from './index.ts';

export interface JobSummary { what: string; model: string; downloadMB: number; /** The other site the work is for. */ for?: string }
export interface ElsewhereSummary { exchange: boolean; market?: boolean; math?: boolean; models: string[]; downloadMB: number }

const DARK = `--b: var(--pagewatt-bg, #1c1c1b); --t: var(--pagewatt-text, #f1f1ec); --m: var(--pagewatt-muted, #a4a49d); --l: var(--pagewatt-border, #3a3a36);
  --k: var(--pagewatt-link, #93c5fd); --f: var(--pagewatt-focus, #60a5fa); --g: var(--pagewatt-bar, #3b82f6); --s: 0 2px 4px rgba(0,0,0,.35), 0 12px 32px rgba(0,0,0,.5); color-scheme: dark;`;

const CSS = `
:host { all: initial; }
.card { --b: var(--pagewatt-bg, #fff); --t: var(--pagewatt-text, #141413); --m: var(--pagewatt-muted, #6b6b66); --l: var(--pagewatt-border, #d6d6d1);
  --a: var(--pagewatt-accent, #2563eb); --o: var(--pagewatt-on-accent, #fff); --k: var(--pagewatt-link, #1d4ed8); --f: var(--pagewatt-focus, #2563eb);
  --g: var(--pagewatt-bar, #2563eb); --s: 0 2px 4px rgba(20,20,19,.06), 0 12px 32px rgba(20,20,19,.16); color-scheme: light;
  position: fixed; z-index: 2147483000; right: 16px; bottom: 16px; max-width: min(420px, calc(100vw - 32px)); background: var(--b); color: var(--t);
  border: 1px solid var(--l); border-radius: var(--pagewatt-radius, 12px); box-shadow: var(--s); font: 14px/1.45 var(--pagewatt-font, system-ui, -apple-system, "Segoe UI", sans-serif);
  -webkit-font-smoothing: antialiased; }
@media (prefers-color-scheme: dark) { .card.auto { ${DARK} } }
.card.dark { ${DARK} }
.card.bl { right: auto; left: 16px; }
.card.bar, .card.top { left: 0; right: 0; bottom: 0; max-width: none; border-radius: 0; border-width: 1px 0 0; }
.card.top { top: 0; bottom: auto; border-width: 0 0 1px; }
.card.bar .banner, .card.top .banner { max-width: 960px; margin: 0 auto; }
.card.mid { inset: 0; margin: auto; height: fit-content; max-height: calc(100% - 32px); overflow: auto; box-shadow: var(--s), 0 0 0 100vmax rgba(0,0,0,.4); }
.card.preview { position: absolute; }
.card.compact { font-size: 13px; } .card.compact .banner { padding: 11px 13px; } .card.compact .banner ul { display: none; }
.card.large { font-size: 15.5px; } .card.large .banner { padding: 20px 22px; } .card.large .banner h2 { font-size: 18px; }
.card.nologo .logo, .card.nologo .brandline { display: none; }
* { box-sizing: border-box; font-family: inherit; }
.banner { padding: 16px 18px; }
.banner h2 { font-size: 16px; line-height: 1.3; margin: 0 0 6px; color: var(--t); }
.banner p { margin: 0 0 8px; }
.banner ul { margin: 0 0 12px; padding-left: 18px; }
.banner li { margin: 2px 0; }
.banner li::marker { color: var(--m); }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
button { font: inherit; font-size: 14px; font-weight: 500; min-height: 36px; border-radius: 6px; padding: 0 14px; cursor: pointer;
  border: 1px solid var(--l); background: color-mix(in srgb, var(--t) 4%, var(--b)); color: var(--t); }
button:hover { background: color-mix(in srgb, var(--t) 9%, var(--b)); }
button.primary { background: var(--a); border-color: transparent; color: var(--o); font-weight: 600; }
button.primary:hover { background: color-mix(in srgb, var(--a) 88%, #000); }
button:focus-visible, a:focus-visible { outline: 2px solid var(--f); outline-offset: 2px; }
@media (pointer: coarse) { button { min-height: 40px; } }
.card.tr { top: 16px; bottom: auto; }
.card.quiet { box-shadow: 0 1px 3px rgba(0,0,0,.12); }
.meter { display: flex; flex-direction: column; }
.tr .meter { flex-direction: column-reverse; }
.full { display: none; width: min(300px, calc(100vw - 56px)); padding: 11px 13px 9px; }
.open .full { display: block; }
.pill { display: flex; align-items: center; padding: 2px; font-size: 12px; color: var(--m); }
.pill button { display: flex; align-items: center; gap: 6px; min-height: 28px; padding: 0 7px; border: 0; background: none; color: inherit; font-size: 12px; font-variant-numeric: tabular-nums; }
.pill button:hover { color: var(--t); background: color-mix(in srgb, var(--t) 8%, var(--b)); }
.pill svg { width: 10px; height: 10px; fill: currentColor; }
.pill .tog { flex: 1; }
.pill span + span:not(:empty)::before { content: "· "; }
.pill i { display: none; font-style: normal; } .open .pill i { display: inline; }
@media (hover: none) { .pill [data-a=stop] i { display: inline; } } /* no tooltip on touch screens: the word shows */
.tuck .pill > :not(.tog), .tuck .pill span { display: none; }
.card.tucked { right: 0; border-radius: 8px 0 0 8px; } .card.bl.tucked { right: auto; left: 0; border-radius: 0 8px 8px 0; }
@media (pointer: coarse) { .pill button { min-height: 40px; min-width: 40px; justify-content: center; } }
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--m); opacity: .6; flex: none; }
.dot.on { background: var(--g); opacity: 1; }
.logo { vertical-align: -2px; flex: none; }
.brandline { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: var(--m); margin-bottom: 6px; }
.brandline .logo { color: var(--t); }
.full small { display: block; color: var(--m); font-size: 12px; }
.bar { height: 3px; background: color-mix(in srgb, var(--t) 12%, transparent); border-radius: 2px; margin-top: 4px; overflow: hidden; }
.bar.off { visibility: hidden; }
.bar i { display: block; height: 100%; background: var(--g); width: 0; }
.stop-ask { margin: 0 0 10px; padding: 9px 10px; border: 1px solid var(--line, color-mix(in srgb, var(--t) 18%, var(--b))); border-radius: 8px; font-size: 13px; }
.stop-ask[hidden] { display: none; } .stop-ask small { margin: 3px 0 8px; } .stop-ask div { display: flex; gap: 8px; flex-wrap: wrap; }
.stop-ask button { min-height: 30px; padding: 0 12px; border-radius: 6px; border: 1px solid color-mix(in srgb, var(--t) 25%, var(--b)); background: var(--b); color: var(--t); font-size: 12px; }
.stop-ask button.go { background: var(--k); border-color: var(--k); color: #fff; }
.full a { color: var(--k); font-size: 12px; } .full p { margin: 8px 0 0; display: flex; flex-wrap: wrap; gap: 4px 12px; }
.fine { color: var(--m); font-size: 12px; margin-top: 10px; } .fine a { color: var(--k); }
.prefs { display: flex; flex-wrap: wrap; gap: 2px 14px; margin: 8px 0 0; font-size: 12px; }
.prefs label { display: flex; align-items: center; gap: 6px; min-height: 28px; cursor: pointer; }
.prefs input { accent-color: var(--a); margin: 0; }
@media (pointer: coarse) { .prefs label { min-height: 40px; } .prefs input { width: 18px; height: 18px; } }
.limit { display: flex; align-items: center; gap: 8px; margin: 8px 0 2px; font-size: 12px; }
.limit input { flex: 1; min-width: 0; accent-color: var(--a); }
.limit output { min-width: 3.2em; text-align: right; font-variant-numeric: tabular-nums; }
button.link { all: unset; color: var(--k); cursor: pointer; text-decoration: underline; font-size: 12px; }
`;

export class UI {
  private host = document.createElement('pagewatt-ui');
  private root = this.host.attachShadow({ mode: 'closed' });
  private card = document.createElement('div');

  private t: Words;
  /** Resolves when the visitor's language is loaded (or English is kept). */
  ready: Promise<void> = Promise.resolve();
  /** Where runner.js was served from: translations sit next to it, in i18n/<lang>.json. */
  static base = 'https://cdn.pagewatt.com/';

  /** cfg: validated banner options (style.ts). into: draw inside this element instead of the page (the dashboard's preview). */
  constructor(private cfg: BannerConfig = {}, private into?: HTMLElement) {
    const style = document.createElement('style');
    style.textContent = CSS;
    const pos = { 'bottom-left': 'bl', bottom: 'bar', top: 'top', center: 'mid' }[cfg.position as string] ?? '';
    this.card.className = ['card', cfg.theme ?? 'auto', pos, cfg.size ?? '', cfg.logo === false ? 'nologo' : '', into ? 'preview' : ''].filter(Boolean).join(' ');
    for (const [k, v] of Object.entries(cssVars(cfg))) this.host.style.setProperty(k, v);
    this.t = EN;
    const lang = cfg.lang ?? visitorLang();
    // Other languages than English: a small file next to runner.js, loaded only when needed. Until it
    // arrives (or if it can't), English. Every string from it is escaped before it is shown.
    this.ready = lang === 'en' ? Promise.resolve() : loadWords(lang).then(w => {
      if (w) { this.t = w; this.card.lang = lang; if (RTL.has(lang)) this.card.dir = 'rtl'; }
    });
    this.card.setAttribute('role', 'region');
    this.card.setAttribute('aria-label', 'PageWatt');
    this.root.append(style, this.card);
  }

  private mount() { if (!this.host.isConnected) (this.into ?? document.body).append(this.host); }
  hide() { this.host.remove(); }

  /** The opt-in. Nothing runs until the visitor presses the yes button. */
  askConsent(site: string, device: string, cap: number, jobs: JobSummary[], extra: ElsewhereSummary, about: DeviceAbout = { rules: [], mobile: false }): Promise<boolean> {
    return this.ready.then(() => this.consent(site, device, cap, jobs, extra, about));
  }
  private consent(site: string, device: string, cap: number, jobs: JobSummary[], extra: ElsewhereSummary, about: DeviceAbout): Promise<boolean> {
    this.mount();
    const t = this.t, c = this.cfg;
    const mb = Math.max(0, extra.downloadMB, ...jobs.map(j => j.downloadMB));
    const what = [...new Set(jobs.map(j => j.what))].join(', ');
    const where = [extra.market ? t.market : '', extra.exchange ? t.exchange : '', extra.math ? t.math : ''].filter(Boolean).join(t.or);
    const gpu = device === 'GPU';
    const sites = [...new Set(jobs.flatMap(j => j.for ? [j.for] : []))].join(', ');
    const intro = !what ? t.gives(esc(where)) : sites ? t.helps(esc(what), esc(sites), where ? esc(where) : '') : t.builds(esc(what), where ? esc(where) : '');
    const heading = c.intro ? esc(c.intro) : c.ads ? t.adsHeading : t.heading(esc(site));
    const yes = t.yes[c.yes ?? (c.ads ? 'lend-ads' : 'lend')], no = t.no[c.no ?? (c.ads ? 'ads' : 'no')];
    this.card.innerHTML = `
      <div class="banner">
        <div class="brandline">${logo(16)}<span>PageWatt</span></div>
        <h2>${heading}</h2>
        <p>${c.noAds ? t.plain(gpu, about.mobile) : t.lead(gpu, about.mobile)} ${intro}</p>
        <ul>${t.points(cap, device, mb).filter((_, i) => i !== 1 || mb >= 1).map(p => `<li>${p}</li>`).join('')}${about.rules.length ? `<li>${about.rules.map(([k, v]) => t.rule(k, v)).join(' ')}</li>` : ''}</ul>
        <div class="row">
          <button class="primary" data-a="yes">${yes}</button>
          <button data-a="no">${no}</button>
        </div>
        <div class="fine">${t.model}: ${esc([...new Set([...jobs.map(j => j.model), ...extra.models])].join(', '))}. ${t.fine} <a href="https://pagewatt.com/privacy/" target="_blank" rel="noopener">${t.privacy}</a> ${this.onManage ? `<button class="link" data-m="1">${t.manage}</button> · ` : ''}<button class="link" data-w="1">${t.wipe}</button></div>
      </div>`;
    return new Promise(resolve => {
      this.card.querySelectorAll<HTMLButtonElement>('button[data-a]').forEach(b => b.addEventListener('click', () => resolve(b.dataset.a === 'yes')));
      this.card.querySelector<HTMLButtonElement>('[data-w]')!.onclick = () => this.onWipe?.();
      this.card.querySelector<HTMLButtonElement>('[data-m]')?.addEventListener('click', () => this.onManage?.());
    });
  }

  /** Set by the runner: "Remove PageWatt data from this site" (asks first). */
  onWipe?: () => void;
  /** Set by the runner: "Manage downloads" opens the storage panel (loaded on demand). */
  onManage?: () => void;
  confirmWipe() { return confirm(this.t.wipeConfirm); }
  /** Shows the outcome of a wipe in place of the banner or meter. */
  wiped(text: string) {
    this.mount();
    this.card.innerHTML = `<div class="banner"><div class="brandline">${logo(16)}<span>PageWatt</span></div><p>${esc(this.t.wiped)} ${esc(text)}</p><div class="row"><button data-a="ok">OK</button></div></div>`;
    this.card.querySelector<HTMLButtonElement>('button')!.onclick = () => this.hide();
  }

  /**
   * The meter: always visible while consent is on. It is a small pill (measured use, Pause, Stop). A click on it
   * opens the details; the last button tucks it against the edge of the window, where the dot stays visible.
   */
  showMeter(handlers: MeterHandlers, impactUrl?: string) {
    void this.ready.then(() => this.meter(handlers, impactUrl));
  }
  private meter(handlers: MeterHandlers, impactUrl?: string) {
    this.mount();
    // Wherever the request was shown, the meter sits in a corner.
    const top = this.card.classList.contains('top'), t = this.t;
    this.card.classList.remove('mid', 'bar', 'top');
    this.card.classList.add('quiet');
    this.card.classList.toggle('tr', top);
    this.card.innerHTML = `
      <div class="meter">
        <div class="full"><div class="stop-ask" hidden role="alertdialog" aria-label="${t.stopAsk}"><b>${t.stopAsk}</b><small>${t.stopNote}</small><div><button class="go" data-a="stop-yes">${t.stopYes}</button><button data-a="stop-no">${t.cancel}</button></div></div><b class="status"></b><small class="detail"></small><div class="bar off"><i></i></div>
          ${handlers.prefs ? `<div class="prefs">${handlers.prefs.charging ? `<label><input type="checkbox" data-p="charging"${handlers.prefs.charging.value ? ' checked' : ''}> ${t.onlyCharging}</label>` : ''}${handlers.prefs.wifi ? `<label><input type="checkbox" data-p="wifi"${handlers.prefs.wifi.value ? ' checked' : ''}> ${t.onlyWifi}</label>` : ''}</div>` : ''}
          ${handlers.limit ? `<label class="limit"><span>${t.limit}</span><input type="range" min="0" max="${handlers.limit.max}" step="5" value="${handlers.limit.value}"><output>${handlers.limit.value}%</output></label>` : ''}
          <p>${impactUrl ? `<a href="${esc(impactUrl)}" target="_blank" rel="noopener" title="${t.impactTitle}">${t.impact}</a>` : ''}${this.onManage ? `<button class="link" data-a="manage">${t.manage}</button>` : ''}<button class="link" data-a="wipe">${t.wipe}</button></p></div>
        <div class="pill"><button class="tog" aria-expanded="false"><b class="dot"></b><span>PageWatt</span><span class="use"></span></button>
          <button data-a="pause"></button>
          <button data-a="stop" title="${t.stopTitle}" aria-label="${t.stop}">${icon('M1 1h8v8H1z')}<i>${t.stop}</i></button>
          <button data-a="tuck" title="${t.minimize}" aria-label="${t.minimize}">${icon('M1 7h8v1.5H1z')}</button></div>
      </div>`;
    const q = <T extends HTMLElement = HTMLButtonElement>(s: string) => this.card.querySelector<T>(s)!;
    const meter = q<HTMLElement>('.meter'), tog = q('.tog'), pause = q('[data-a=pause]');
    const show = (open: boolean, tuck: boolean) => {
      meter.className = `meter${open ? ' open' : ''}${tuck ? ' tuck' : ''}`;
      this.card.classList.toggle('tucked', tuck);
      tog.setAttribute('aria-expanded', String(open));
      if (!this.into) try { localStorage.setItem(TUCKED, tuck ? '1' : ''); } catch { /* private mode */ }
    };
    let tucked = false;
    try { tucked = !this.into && !!localStorage.getItem(TUCKED); } catch { /* private mode */ }
    show(false, tucked);
    tog.onclick = () => show(!/open|tuck/.test(meter.className), false); // tucked: back to the pill first
    q('[data-a=tuck]').onclick = () => { show(false, true); tog.focus(); };
    let paused = false;
    const label = () => {
      const w = paused ? t.resume : t.pause;
      pause.title = w; pause.setAttribute('aria-label', w);
      pause.innerHTML = `${icon(paused ? 'M2 0l8 5-8 5z' : 'M1 1h3v8H1zM6 1h3v8H6z')}<i>${w}</i>`;
    };
    label();
    pause.onclick = () => { paused = !paused; label(); paused ? handlers.pause() : handlers.resume(); };
    // Stop takes two steps: it asks first, with Pause as the lighter choice (touch screens show no tooltip).
    const ask = q<HTMLElement>('.stop-ask');
    q('[data-a=stop]').onclick = () => { show(true, false); ask.hidden = false; q('[data-a=stop-yes]').focus(); };
    q('[data-a=stop-no]').onclick = () => { ask.hidden = true; };
    q('[data-a=stop-yes]').onclick = () => { ask.hidden = true; handlers.stop(); };
    q('[data-a=wipe]').onclick = () => this.onWipe?.();
    const m = q('[data-a=manage]');
    if (m) m.onclick = () => this.onManage?.();
    for (const [k, tg] of Object.entries(handlers.prefs ?? {}) as Array<[string, Toggle | undefined]>) {
      const box = this.card.querySelector<HTMLInputElement>(`[data-p=${k}]`);
      if (box && tg) box.onchange = () => tg.set(box.checked);
    }
    const range = this.card.querySelector<HTMLInputElement>('.limit input'), out = this.card.querySelector<HTMLOutputElement>('.limit output');
    if (range && out && handlers.limit) {
      const lim = handlers.limit;
      range.setAttribute('aria-valuetext', `${range.value}%`);
      range.oninput = () => { out.textContent = `${range.value}%`; range.setAttribute('aria-valuetext', `${range.value}%`); };
      range.onchange = () => lim.set(Number(range.value));
    }
    if (this.last) this.setStatus(...this.last);
  }
  private last?: [string, string, boolean, number | undefined, string];

  /** Shows a limit set elsewhere (another tab of the same site) without calling the meter's handler again. */
  setLimit(value: number) {
    const range = this.card.querySelector<HTMLInputElement>('.limit input'), out = this.card.querySelector<HTMLOutputElement>('.limit output');
    if (!range || !out) return;
    range.value = String(value); out.textContent = `${range.value}%`; range.setAttribute('aria-valuetext', `${range.value}%`);
  }

  /** active: compute is in use right now. use: what the pill says, e.g. "24%" (measured use). */
  setStatus(status: string, detail: string, active: boolean, fraction?: number, use = '') {
    const q = <T extends Element>(s: string) => this.card.querySelector<T>(s);
    this.last = [status, detail, active, fraction, use]; // shown once the meter is drawn (it waits for the translation)
    if (!q('.meter')) return;
    q('.status')!.textContent = status;
    q('.detail')!.textContent = detail;
    q('.use')!.textContent = use;
    const tog = q<HTMLElement>('.tog')!;
    tog.title = `${status}. ${detail}`;
    tog.setAttribute('aria-label', `PageWatt ${use}. ${status}`);
    q('.dot')!.classList.toggle('on', active || use.endsWith('%')); // steady between two bursts of work
    const bar = q<HTMLElement>('.bar')!;
    bar.classList.toggle('off', fraction === undefined); // keeps its space: the meter never changes size
    if (fraction !== undefined) q<HTMLElement>('.bar i')!.style.width = `${Math.round(fraction * 100)}%`;
  }
}

/** Set while the visitor keeps the meter tucked against the edge on this site. */
const TUCKED = 'pagewatt:tucked';
const icon = (d: string) => `<svg viewBox="0 0 10 10" aria-hidden="true"><path d="${d}"/></svg>`;

/** The PageWatt logo (brand/logo.svg), drawn in the text color. */
const logo = (px: number) =>
  `<svg class="logo" viewBox="0 0 120 128" width="${Math.round(px * 120 / 128)}" height="${px}" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M10 0h100a10 10 0 0 1 10 10v108a10 10 0 0 1-10 10H10a10 10 0 0 1-10-10V10A10 10 0 0 1 10 0ZM6.5 24.5V118a3.5 3.5 0 0 0 3.5 3.5h100a3.5 3.5 0 0 0 3.5-3.5V24.5ZM9.9 12.6a4.1 4.1 0 1 0 8.2 0a4.1 4.1 0 1 0-8.2 0ZM22.3 12.6a4.1 4.1 0 1 0 8.2 0a4.1 4.1 0 1 0-8.2 0ZM34.8 12.6a4.1 4.1 0 1 0 8.2 0a4.1 4.1 0 1 0-8.2 0ZM73.9 33l-8 31.5h21.5l-40.8 48.7 8-31.6H33.2ZM64.3 51.8l-4.4 17.4h17.4L56.2 94.5l4.4-17.6H43.3Z"/></svg>`;

const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

interface Words {
  heading(site: string): string; adsHeading: string; lead(gpu: boolean, mobile?: boolean): string; plain(gpu: boolean, mobile?: boolean): string;
  rule(key: DeviceRule[0], v: Record<string, number>): string; onlyCharging: string; onlyWifi: string;
  builds(what: string, where: string): string; gives(where: string): string; helps(what: string, sites: string, where: string): string;
  market: string; exchange: string; math: string; or: string;
  points(cap: number, device: string, mb: number): string[];
  yes: Record<YesLabel, string>; no: Record<NoLabel, string>;
  model: string; fine: string; privacy: string; pause: string; resume: string; stop: string; stopTitle: string; stopAsk: string; stopNote: string; stopYes: string; cancel: string; impact: string; impactTitle: string; manage: string; wipe: string; wipeConfirm: string; wiped: string; minimize: string;
  limit: string;
}

// The consent wording is PageWatt's reviewed text: sites choose the heading and button labels only.
// English is built in; the other languages are packages/runner/i18n/<lang>.json, served next to runner.js.
const EN: Words = {
  heading: s => `Support ${s} without ads?`,
  adsHeading: 'Lend compute instead of seeing ads?',
  lead: (gpu, mobile) => `Instead of showing you ads, this site can borrow a small slice of your ${mobile ? "device's" : "computer's"} ${gpu ? 'graphics chip' : 'processor'} while you read.`,
  plain: (gpu, mobile) => `This site can borrow a small slice of your ${mobile ? "device's" : "computer's"} ${gpu ? 'graphics chip' : 'processor'} while you read.`,
  rule: (k, v) => ({
    battery: `On battery it uses at most ${v.cap}% and stops when the charge falls below ${v.level}%.`,
    batteryOff: 'It pauses while this computer runs on battery.',
    mobileBattery: `On this phone or tablet it stops when the battery falls below ${v.level}%.`,
    mobileCharging: 'On this phone or tablet it works only while the device is charging.',
    mobileData: `On mobile data it downloads at most ${v.mb} MB per model.`,
    mobileDataOff: 'It pauses on mobile data.'
  })[k],
  onlyCharging: 'Only while charging', onlyWifi: 'Only on Wi-Fi',
  builds: (what, where) => `It does this site's own AI work: <b>${what}</b>.${where ? ` When this site has nothing to do, the same slice helps ${where}.` : ''}`,
  gives: where => `This site gives that slice to ${where}.`,
  helps: (what, sites, where) => `It does AI work for ${sites}: <b>${what}</b>.${where ? ` When this site has nothing to do, the same slice helps ${where}.` : ''}`,
  market: "buyers' jobs on public data or pseudonymized text fragments (this site may be paid)", exchange: "other sites' public pages (they pay this site in credits)",
  math: 'GIMPS (the Great Internet Mersenne Prime Search, a volunteer mathematics project: your browser tests possible factors of very large numbers, and nobody is paid)',
  or: ', or ',
  points: (cap, device, mb) => [
    `Uses at most ${cap}% of your ${device}, only while this tab is open and in view.`,
    `Downloads an AI model once (about ${mb} MB, from Hugging Face).`,
    'Runs only approved, sandboxed AI models. No mining, no personal data.',
    "1 task in 100 (1%) goes to PageWatt's own public-data jobs, which keep its servers running.",
    'You see a meter the whole time, where you can lower the limit or stop with one click.'],
  yes: { lend: 'Lend compute', 'lend-ads': 'Lend compute, hide ads', support: 'Support with compute' },
  no: { no: 'No thanks', later: 'Not now', ads: 'No, show ads' },
  model: 'Model', fine: 'Only public content is processed. Powered by PageWatt.', privacy: 'Privacy',
  pause: 'Pause', resume: 'Resume', stop: 'Stop', stopTitle: 'Stop lending on this site',
  stopAsk: 'Stop lending on this site for 30 days?', stopNote: 'The request will not be shown again during that time. Pause stops the work on this page only.', stopYes: 'Stop for 30 days', cancel: 'Cancel',
  impact: 'Impact', impactTitle: 'What your lent compute did (private page, no account)',
  manage: 'Manage downloads', wipe: 'Remove PageWatt data from this site',
  wipeConfirm: 'Stop PageWatt and remove everything it stored in this browser for this site (your choice, the random contributor key, downloaded AI models)? Other sites keep their own copy until you remove it there.',
  wiped: 'PageWatt stopped and its data for this site was removed.', minimize: 'Minimize', limit: 'Your limit'
};


/** Languages with a translation file (packages/runner/i18n). */
export const LANGS = ['en', 'fr', 'es', 'de', 'it', 'pt', 'nl', 'pl', 'ru', 'tr', 'ar', 'hi', 'zh', 'ja', 'ko', 'id', 'vi'] as const;
const RTL = new Set(['ar']);

/** The visitor's first preferred language that has a translation, else English. */
function visitorLang(): string {
  for (const l of navigator.languages ?? [navigator.language]) {
    const code = (l ?? '').toLowerCase().split('-')[0]!;
    if ((LANGS as readonly string[]).includes(code)) return code;
  }
  return 'en';
}

/** What the banner says about the device: a phone or tablet, and its battery and mobile-data rules. */
export interface DeviceAbout { rules: DeviceRule[]; mobile: boolean }

/** A translation file: plain strings with {placeholders}; no markup (everything is escaped). */
interface WordsFile {
  heading: string; adsHeading: string; leadGpu: string; leadCpu: string; plainGpu?: string; plainCpu?: string; builds: string; buildsWhere: string; gives: string; helps?: string;
  market: string; exchange: string; math?: string; or: string; deviceGpu: string; deviceCpu: string; points: string[];
  yes: Record<YesLabel, string>; no: Record<NoLabel, string>;
  model: string; fine: string; privacy: string; pause: string; resume: string; stop: string; stopTitle: string; stopAsk?: string; stopNote?: string; stopYes?: string; cancel?: string; impact: string; impactTitle: string;
  manage: string; wipe: string; wipeConfirm: string; wiped: string; minimize?: string; limit?: string;
  /** Phones and tablets ("your device's graphics chip"). */
  leadMobile?: string; plainMobile?: string;
  /** Battery and mobile-data lines ({cap}, {level}, {mb}) and the meter's two device choices. */
  rules?: Partial<Record<DeviceRule[0], string>>; onlyCharging?: string; onlyWifi?: string;
}

/** Fills {name} placeholders of an escaped template with values (already escaped by the caller, as for English). */
const fill = (tpl: string, v: Record<string, string | number>) => esc(tpl).replace(/\{(\w+)\}/g, (m, k: string) => k in v ? String(v[k]) : m);

export function fromFile(f: WordsFile): Words {
  const e = (x: Record<string, string>) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, esc(v)]));
  return {
    heading: site => fill(f.heading, { site }), adsHeading: esc(f.adsHeading),
    lead: (gpu, mobile) => mobile && gpu ? (f.leadMobile ? esc(f.leadMobile) : EN.lead(gpu, mobile)) : esc(gpu ? f.leadGpu : f.leadCpu),
    plain: (gpu, mobile) => { const p = mobile && gpu ? f.plainMobile : gpu ? f.plainGpu : f.plainCpu; return p ? esc(p) : EN.plain(gpu, mobile); },
    rule: (k, v) => { const r = f.rules?.[k]; return r ? fill(r, v) : EN.rule(k, v); },
    onlyCharging: esc(f.onlyCharging ?? EN.onlyCharging), onlyWifi: esc(f.onlyWifi ?? EN.onlyWifi),
    builds: (what, where) => fill(f.builds, { what: `<b>${what}</b>` }) + (where ? ' ' + fill(f.buildsWhere, { where }) : ''),
    gives: where => fill(f.gives, { where }),
    helps: (what, sites, where) => f.helps ? fill(f.helps, { what: `<b>${what}</b>`, sites }) + (where ? ' ' + fill(f.buildsWhere, { where }) : '') : EN.helps(what, sites, where),
    market: f.market, exchange: f.exchange, math: f.math ?? EN.math, or: f.or,
    points: (cap, device, mb) => f.points.map(p => fill(p, { cap, mb, device: esc(device === 'GPU' ? f.deviceGpu : f.deviceCpu) })),
    yes: e(f.yes) as Record<YesLabel, string>, no: e(f.no) as Record<NoLabel, string>,
    model: esc(f.model), fine: esc(f.fine), privacy: esc(f.privacy), pause: esc(f.pause), resume: esc(f.resume), stop: esc(f.stop), stopTitle: esc(f.stopTitle),
    stopAsk: esc(f.stopAsk ?? EN.stopAsk), stopNote: esc(f.stopNote ?? EN.stopNote), stopYes: esc(f.stopYes ?? EN.stopYes), cancel: esc(f.cancel ?? EN.cancel),
    impact: esc(f.impact), impactTitle: esc(f.impactTitle), manage: esc(f.manage), wipe: esc(f.wipe), wipeConfirm: f.wipeConfirm, wiped: f.wiped, minimize: esc(f.minimize ?? EN.minimize), limit: esc(f.limit ?? EN.limit)
  };
}

async function loadWords(lang: string): Promise<Words | null> {
  if (!(LANGS as readonly string[]).includes(lang)) return null;
  try {
    const r = await fetch(new URL(`i18n/${lang}.json`, UI.base).href);
    return r.ok ? fromFile(await r.json() as WordsFile) : null;
  } catch { return null; }
}
