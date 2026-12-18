// Consent banner and meter. Everything a visitor sees is plain and honest: what runs, how much,
// how to stop. Shadow DOM keeps the site's styles out and ours in.

export interface JobSummary { what: string; model: string; downloadMB: number }
export interface ElsewhereSummary { exchange: boolean; cause: boolean; market?: boolean; models: string[]; downloadMB: number }

const CSS = `
:host { all: initial; }
* { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
.card { position: fixed; z-index: 2147483000; right: 16px; bottom: 16px; max-width: 420px; background: #fff; color: #1d2430;
  border: 1px solid #d5dae2; border-radius: 12px; box-shadow: 0 8px 28px rgba(0,0,0,.18); font-size: 14px; line-height: 1.45; }
.banner { padding: 16px 18px; }
.banner h2 { font-size: 16px; margin: 0 0 6px; }
.banner p { margin: 0 0 8px; }
.banner ul { margin: 0 0 12px; padding-left: 18px; }
.banner li { margin: 2px 0; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
button { font: inherit; font-size: 14px; border-radius: 8px; padding: 7px 12px; cursor: pointer; border: 1px solid #c3cad6; background: #f4f6f9; color: #1d2430; }
button.primary { background: #1f6f43; border-color: #1f6f43; color: #fff; font-weight: 600; }
button:focus-visible { outline: 2px solid #2f6fd6; outline-offset: 2px; }
.meter { padding: 9px 12px; display: flex; gap: 10px; align-items: center; width: min(410px, calc(100vw - 56px)); box-sizing: border-box; }
.dot { width: 9px; height: 9px; border-radius: 50%; background: #9aa3b0; flex: none; }
.dot.on { background: #2e9b5b; animation: pulse 1.6s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .dot.on { animation: none; } }
.text { flex: 1; min-width: 0; }
.line, .text small { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.text { cursor: pointer; border-radius: 6px; }
.text:hover .more { color: #1d2430; }
.more { float: right; margin-left: 6px; color: #5a6474; font-size: 11px; line-height: 20px; }
.meter.open { align-items: flex-start; }
.meter.open .line, .meter.open .text small { white-space: normal; overflow: visible; }
.text b { font-weight: 600; }
.logo { vertical-align: -2px; flex: none; }
.brandline { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: #5a6474; margin-bottom: 6px; }
.brandline .logo { color: #1d2430; }
.text small { display: block; color: #5a6474; font-size: 12px; }
.bar { height: 3px; background: #e6e9ee; border-radius: 2px; margin-top: 4px; overflow: hidden; }
.bar.off { visibility: hidden; }
.bar i { display: block; height: 100%; background: #2e9b5b; width: 0; }
.meter button { padding: 4px 9px; font-size: 13px; flex: none; }
.meter button[data-a=pause] { min-width: 68px; }
.impact { flex: none; font-size: 13px; color: #2f6fd6; text-decoration: none; }
.impact:hover { text-decoration: underline; }
.fine { color: #5a6474; font-size: 12px; margin-top: 10px; }
`;

export class UI {
  private host = document.createElement('pagewatt-ui');
  private root = this.host.attachShadow({ mode: 'closed' });
  private card = document.createElement('div');

  constructor() {
    const style = document.createElement('style');
    style.textContent = CSS;
    this.card.className = 'card';
    this.card.setAttribute('role', 'region');
    this.card.setAttribute('aria-label', 'PageWatt');
    this.root.append(style, this.card);
  }

  private mount() { if (!this.host.isConnected) document.body.append(this.host); }
  hide() { this.host.remove(); }

  /** The opt-in. Nothing runs until the visitor presses "Lend compute". */
  askConsent(site: string, device: string, cap: number, jobs: JobSummary[], extra: ElsewhereSummary): Promise<boolean> {
    this.mount();
    const mb = Math.max(0, extra.downloadMB, ...jobs.map(j => j.downloadMB));
    const what = [...new Set(jobs.map(j => j.what))].join(', ');
    const where = [extra.market ? "paying customers' jobs on public data (this site is paid)" : '', extra.exchange ? "other sites' public pages (they pay this site in credits)" : '', extra.cause ? 'open-data causes, such as a free search index of public-domain books' : ''].filter(Boolean).join(', or ');
    const chip = device === 'GPU' ? 'graphics chip' : 'processor';
    const intro = what
      ? `It builds <b>${esc(what)}</b> from this site's public pages.${where ? ` When this site has nothing to do, the same slice helps ${esc(where)}.` : ''}`
      : `This site gives that slice to ${esc(where)}.`;
    this.card.innerHTML = `
      <div class="banner">
        <div class="brandline">${logo(16)}<span>PageWatt</span></div>
        <h2>Support ${esc(site)} without ads?</h2>
        <p>Instead of showing you ads, this site can borrow a small slice of your computer's ${chip} while you read. ${intro}</p>
        <ul>
          <li>Uses at most ${cap}% of your ${device}, only while this tab is open and in view.</li>
          <li>Downloads an AI model once (about ${mb} MB, from Hugging Face).</li>
          <li>Runs only approved, sandboxed AI models. No mining, no personal data.</li>
          <li>1 task in 20 (5%) goes to PageWatt's own public-data jobs, which keep its servers running.</li>
          <li>You see a meter the whole time and can stop with one click.</li>
        </ul>
        <div class="row">
          <button class="primary" data-a="yes">Lend compute</button>
          <button data-a="no">No thanks</button>
        </div>
        <div class="fine">Model: ${esc([...new Set([...jobs.map(j => j.model), ...extra.models])].join(', '))}. Only public content is processed. Powered by PageWatt.</div>
      </div>`;
    return new Promise(resolve => {
      this.card.querySelectorAll('button').forEach(b => b.addEventListener('click', () => resolve(b.dataset.a === 'yes')));
    });
  }

  /** The meter: always visible while consent is on. */
  showMeter(handlers: { pause: () => void; resume: () => void; stop: () => void }, impactUrl?: string) {
    this.mount();
    this.card.innerHTML = `
      <div class="meter">
        <span class="dot"></span>
        <div class="text" aria-live="polite" role="button" tabindex="0" aria-expanded="false" title="Show all"><span class="more" aria-hidden="true">▼</span><div class="line">${logo(13)} <b>PageWatt</b> <span class="status"></span></div><small class="detail"></small>
          <div class="bar off"><i></i></div></div>
        ${impactUrl ? `<a class="impact" href="${esc(impactUrl)}" target="_blank" rel="noopener" title="What your lent compute did (private page, no account)">Impact</a>` : ''}
        <button data-a="pause">Pause</button>
        <button data-a="stop" title="Stop and don't ask again on this site">Stop</button>
      </div>`;
    // A click on the text opens the full status (closed, the meter keeps one fixed size).
    const text = this.card.querySelector<HTMLElement>('.text')!, meter = this.card.querySelector<HTMLElement>('.meter')!;
    const toggle = () => {
      const open = meter.classList.toggle('open');
      text.setAttribute('aria-expanded', String(open));
      text.title = open ? 'Show less' : 'Show all';
      text.querySelector('.more')!.textContent = open ? '▲' : '▼';
    };
    text.onclick = toggle;
    text.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } };
    const pause = this.card.querySelector<HTMLButtonElement>('[data-a=pause]')!;
    pause.onclick = () => {
      if (pause.textContent === 'Pause') { pause.textContent = 'Resume'; handlers.pause(); }
      else { pause.textContent = 'Pause'; handlers.resume(); }
    };
    this.card.querySelector<HTMLButtonElement>('[data-a=stop]')!.onclick = handlers.stop;
  }

  /** active: compute is in use right now (the dot pulses). */
  setStatus(status: string, detail: string, active: boolean, fraction?: number) {
    const q = <T extends Element>(s: string) => this.card.querySelector<T>(s);
    if (!q('.meter')) return;
    q('.status')!.textContent = status;
    q('.detail')!.textContent = detail;
    q('.dot')!.classList.toggle('on', active);
    const bar = q<HTMLElement>('.bar')!;
    bar.classList.toggle('off', fraction === undefined); // keeps its space: the meter never changes size
    if (fraction !== undefined) q<HTMLElement>('.bar i')!.style.width = `${Math.round(fraction * 100)}%`;
  }
}

/** The PageWatt logo (brand/logo.svg), drawn in the text color. */
const logo = (px: number) =>
  `<svg class="logo" viewBox="0 0 120 128" width="${Math.round(px * 120 / 128)}" height="${px}" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M10 0h100a10 10 0 0 1 10 10v108a10 10 0 0 1-10 10H10a10 10 0 0 1-10-10V10A10 10 0 0 1 10 0ZM6.5 24.5V118a3.5 3.5 0 0 0 3.5 3.5h100a3.5 3.5 0 0 0 3.5-3.5V24.5ZM9.9 12.6a4.1 4.1 0 1 0 8.2 0a4.1 4.1 0 1 0-8.2 0ZM22.3 12.6a4.1 4.1 0 1 0 8.2 0a4.1 4.1 0 1 0-8.2 0ZM34.8 12.6a4.1 4.1 0 1 0 8.2 0a4.1 4.1 0 1 0-8.2 0ZM73.9 33l-8 31.5h21.5l-40.8 48.7 8-31.6H33.2ZM64.3 51.8l-4.4 17.4h17.4L56.2 94.5l4.4-17.6H43.3Z"/></svg>`;

const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
