// Banner customizer (site page): colors, font, position, wording options, a live preview drawn by the
// real runner banner (no compute: it only renders), and the snippet that carries the settings as
// data-* attributes (no server call needed to render). Also the "lend compute instead of ads" kit.

import { UI } from '../../../packages/runner/src/ui.ts';
import { parseConfig, toAttributes, type BannerConfig } from '../../../packages/runner/src/style.ts';
import { INLINE_SNIPPET } from '../../../packages/runner/src/lend.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const KEY = (site: string) => `pagewatt-banner:${site}`;

/** Banner languages (packages/runner/i18n): "Auto" picks the visitor's first preferred one, else English. */
const LANG_NAMES: Array<[string, string]> = [['en', 'English'], ['fr', 'Français'], ['es', 'Español'], ['de', 'Deutsch'], ['it', 'Italiano'],
  ['pt', 'Português'], ['nl', 'Nederlands'], ['pl', 'Polski'], ['ru', 'Русский'], ['tr', 'Türkçe'], ['ar', 'العربية'], ['hi', 'हिन्दी'],
  ['zh', '中文（简体）'], ['ja', '日本語'], ['ko', '한국어'], ['id', 'Bahasa Indonesia'], ['vi', 'Tiếng Việt']];
const opt = (v: string, label: string) => `<option value="${v}">${label}</option>`;

export function bannerCard(): string {
  const color = (name: string, label: string) =>
    `<label>${label} <span class="row"><input type="color" data-pick="${name}"><input type="text" name="${name}" placeholder="default" size="12" class="mono"></span></label>`;
  return `<details class="card collapsible" id="banner-card">
    <summary><h2>Banner</h2><span class="muted small">Colors, position, language and wording of the consent banner. These settings are optional.</span></summary>
    <p class="muted small">Match the consent banner and meter to your site. The settings travel in the snippet, so the
    banner renders without any extra request. The consent explanation itself stays PageWatt's reviewed wording.</p>
    <form id="banner-form" class="banner-form">
      <fieldset><legend>Colors</legend>
        ${color('bg', 'Background')}${color('text', 'Text')}${color('accent', 'Button and meter')}${color('onAccent', 'Button text')}${color('link', 'Links and focus')}
      </fieldset>
      <fieldset><legend>Shape and type</legend>
        <label>Font <input type="text" name="font" placeholder='Georgia, "Times New Roman", serif' class="mono"></label>
        <label>Corner radius <input type="number" name="radius" min="0" max="24" placeholder="12"> px</label>
        <label>Position <select name="position">${opt('bottom-right', 'Bottom right card')}${opt('bottom-left', 'Bottom left card')}${opt('bottom', 'Bottom bar')}${opt('top', 'Top bar')}${opt('center', 'Centered popup')}</select></label>
        <label>Size <select name="size">${opt('normal', 'Normal')}${opt('compact', 'Compact (hides the bullet list)')}${opt('large', 'Large')}</select></label>
        <label>Theme <select name="theme">${opt('auto', "Auto (visitor's light/dark setting)")}${opt('light', 'Light')}${opt('dark', 'Dark')}</select></label>
        <label><input type="checkbox" name="logo" checked> Show the PageWatt logo</label>
      </fieldset>
      <fieldset><legend>Wording</legend>
        <label>Language <select name="lang">${opt('', "Auto (visitor's browser)")}${LANG_NAMES.map(([v, l]) => opt(v, l)).join('')}</select></label>
        <label><input type="checkbox" name="ads"> Offer: lend compute instead of seeing ads</label>
        <label>Heading <input type="text" name="intro" maxlength="80" placeholder="Support example.org without ads?"></label>
        <label>Yes button <select name="yes">${opt('lend', 'Lend compute')}${opt('lend-ads', 'Lend compute, hide ads')}${opt('support', 'Support with compute')}</select></label>
        <label>No button <select name="no">${opt('no', 'No thanks')}${opt('later', 'Not now')}${opt('ads', 'No, show ads')}</select></label>
      </fieldset>
    </form>
    <div class="row" style="margin:10px 0"><b>Preview</b>
      <button type="button" data-view="banner">Banner</button><button type="button" data-view="meter">Meter</button>
      <span class="muted small">The preview is drawn by the runner, without running any work.</span></div>
    <div id="banner-preview" style="position:relative;height:440px;overflow:hidden;transform:translateZ(0);contain:paint;isolation:isolate;z-index:0;border:1px solid var(--border, #d6d6d1);border-radius:8px;background:repeating-linear-gradient(0deg,transparent 0 22px,rgba(127,127,127,.12) 22px 23px)"></div>
    <p id="banner-errors" class="small"></p>
    <h3>Your snippet</h3>
    <pre id="banner-snippet"></pre><button id="copy-banner">Copy</button>
    <div id="ads-kit" hidden>
      <h3>Hide ads for lenders</h3>
      <p class="muted small">1. Put this in <code>&lt;head&gt;</code>, before your ad code. It prevents ads from appearing briefly for returning lenders.</p>
      <pre id="ads-inline">${esc(INLINE_SNIPPET)}</pre><button id="copy-inline">Copy</button>
      <p class="muted small">2. Hide ad slots with CSS, or gate your ad script. Full examples (AdSense, Ad Manager, PHP, Node, WordPress):
      <a href="https://pagewatt.com/docs/ads-off/" target="_blank" rel="noopener">Lend compute instead of ads</a>.</p>
      <pre>${esc(`.pagewatt-lending .ad-slot { display: none; }

// Load ads only for visitors who don't lend
function loadAds() { /* your ad tag */ }
if (!document.documentElement.classList.contains('pagewatt-lending')) loadAds();
document.addEventListener('pagewatt:stop', loadAds);`)}</pre>
    </div>
  </details>`;
}

/** Reads the form into a validated config (the same parser the runner uses). */
function readForm(f: HTMLFormElement): { cfg: BannerConfig; dropped: string[] } {
  const v = (n: string) => (f.elements.namedItem(n) as HTMLInputElement).value.trim();
  const checked = (n: string) => (f.elements.namedItem(n) as HTMLInputElement).checked;
  const raw: Record<string, string> = {
    bg: v('bg'), text: v('text'), accent: v('accent'), onAccent: v('onAccent'), link: v('link'), font: v('font'), radius: v('radius'),
    position: v('position'), size: v('size'), theme: v('theme'), lang: v('lang'), intro: v('intro'), yes: v('yes'), no: v('no'),
    logo: checked('logo') ? '' : 'off', ads: checked('ads') ? '1' : ''
  };
  const cfg = parseConfig(raw);
  const dropped = Object.entries(raw).filter(([k, val]) => val && !(k in cfg) && k !== 'logo' && k !== 'ads').map(([k]) => k);
  return { cfg, dropped };
}

/** The site's snippet with the settings as data-* attributes. */
export function snippetWith(base: string, cfg: BannerConfig): string {
  const attrs = toAttributes(cfg).map(([k, val]) => ` ${k}="${val.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}"`).join('');
  return base.replace(/ defer><\/script>$/, `${attrs} defer></script>`);
}

export function bindBanner(site: string, baseSnippet: string, copy: (text: string, btn: HTMLButtonElement) => Promise<void>) {
  const form = document.getElementById('banner-form') as HTMLFormElement | null;
  if (!form) return;
  const preview = document.getElementById('banner-preview')!;
  let view: 'banner' | 'meter' = 'banner', ui: UI | null = null;

  // Settings are remembered in this browser; the snippet is the source of truth.
  try {
    const saved = JSON.parse(localStorage.getItem(KEY(site)) ?? '{}') as Record<string, string | boolean>;
    for (const [k, val] of Object.entries(saved)) {
      const el = form.elements.namedItem(k) as HTMLInputElement | null;
      if (el) { if (el.type === 'checkbox') el.checked = val === true; else el.value = String(val); }
    }
  } catch { /* nothing saved */ }

  const render = () => {
    const { cfg, dropped } = readForm(form);
    localStorage.setItem(KEY(site), JSON.stringify(Object.fromEntries([...form.elements].filter((e): e is HTMLInputElement => !!(e as HTMLInputElement).name)
      .map(e => [e.name, e.type === 'checkbox' ? e.checked : e.value]))));
    for (const p of form.querySelectorAll<HTMLInputElement>('[data-pick]')) {
      const t = (form.elements.namedItem(p.dataset.pick!) as HTMLInputElement).value;
      if (/^#[0-9a-f]{6}$/i.test(t)) p.value = t;
    }
    document.getElementById('banner-errors')!.innerHTML = dropped.length
      ? `<span class="error">Not a valid value, ignored: ${dropped.map(esc).join(', ')}. Colors: #hex, rgb(), hsl() or a color name. Font: a font-family list.</span>` : '';
    ui?.hide();
    ui = new UI(cfg, preview);
    const sample = [{ what: 'a search index', model: 'Xenova/all-MiniLM-L6-v2', downloadMB: 23 }];
    if (view === 'banner') void ui.askConsent(location.hostname === 'localhost' ? 'example.org' : 'your site', 'GPU', 30, sample, { exchange: true, models: [], downloadMB: 0 });
    else {
      ui.showMeter({ pause: () => {}, resume: () => {}, stop: () => {} }, 'https://impact.pagewatt.com');
      ui.setStatus('Working: a search index', 'Up to 30% of your GPU · 12 tasks done', true, 0.4, '24%');
    }
    document.getElementById('banner-snippet')!.textContent = snippetWith(baseSnippet, cfg);
    document.getElementById('ads-kit')!.hidden = !cfg.ads;
  };
  form.addEventListener('input', e => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.pick) (form.elements.namedItem(t.dataset.pick) as HTMLInputElement).value = t.value;
    if (t.name === 'ads' && t.checked) {
      (form.elements.namedItem('yes') as HTMLSelectElement).value = 'lend-ads';
      (form.elements.namedItem('no') as HTMLSelectElement).value = 'ads';
    }
    render();
  });
  document.querySelectorAll<HTMLButtonElement>('#banner-card [data-view]').forEach(b => b.onclick = () => { view = b.dataset.view as typeof view; render(); });
  document.getElementById('copy-banner')!.onclick = e => void copy(document.getElementById('banner-snippet')!.textContent!, e.target as HTMLButtonElement);
  document.getElementById('copy-inline')!.onclick = e => void copy(INLINE_SNIPPET, e.target as HTMLButtonElement);
  // The preview draws the banner: only once the card is opened.
  const card = document.getElementById('banner-card') as HTMLDetailsElement;
  if (card.open) render(); else card.addEventListener('toggle', () => { if (card.open) render(); }, { once: true });
}
