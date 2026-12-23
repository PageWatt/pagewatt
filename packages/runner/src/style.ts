// Banner look, from the snippet's data-* attributes (no server call needed to render).
// Every value is checked against a strict pattern before it reaches CSS: a site cannot inject
// CSS or HTML through its snippet, and the consent wording itself is not configurable
// (only a one-line intro and a choice among honest button labels).

export type Position = 'bottom-right' | 'bottom-left' | 'bottom' | 'top' | 'center';
export type Size = 'compact' | 'normal' | 'large';
export type Theme = 'auto' | 'light' | 'dark';
export type Lang = 'en' | 'fr' | 'es' | 'de' | 'it' | 'pt' | 'nl' | 'pl' | 'ru' | 'tr' | 'ar' | 'hi' | 'zh' | 'ja' | 'ko' | 'id' | 'vi';

export interface BannerConfig {
  bg?: string; text?: string; accent?: string; onAccent?: string; link?: string;
  font?: string; radius?: number;
  position?: Position; size?: Size; theme?: Theme; logo?: boolean; lang?: Lang;
  /** One plain-text line replacing the heading, e.g. "Support Example.org without ads". */
  intro?: string;
  /** Button label keys (see LABELS in ui.ts): honest choices only. */
  yes?: YesLabel; no?: NoLabel;
  /** The site offers "lend compute instead of seeing ads": the default heading and labels say so. */
  ads?: boolean;
  /** The site shows no ads at all (data-ads="none"): the opening sentence does not mention ads. */
  noAds?: boolean;
}

export const YES_LABELS = ['lend', 'lend-ads', 'support'] as const;
export const NO_LABELS = ['no', 'later', 'ads'] as const;
export type YesLabel = typeof YES_LABELS[number];
export type NoLabel = typeof NO_LABELS[number];

const NAMED = /^[a-z]{3,20}$/;
const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC = /^(?:rgb|rgba|hsl|hsla|oklch|oklab)\(\s*[-0-9.%\s,/a-z]{1,60}\)$/i;

/** A CSS color: #hex, rgb()/hsl()/oklch() with plain numbers, or a named color. */
export function isColor(v: string): boolean {
  return HEX.test(v) || NAMED.test(v) || FUNC.test(v); // no ; { } quotes or backslash: nothing can break out
}

/** A CSS font-family list: quoted names or bare words, commas between, nothing else. */
export function isFont(v: string): boolean {
  if (v.length > 120) return false;
  return v.split(',').every(p => /^\s*(?:"[\w .-]{1,40}"|'[\w .-]{1,40}'|[A-Za-z][\w -]{0,40})\s*$/.test(p));
}

const pick = <T extends string>(v: string | undefined, allowed: readonly T[]): T | undefined =>
  allowed.includes(v as T) ? v as T : undefined;

/** Reads a snippet's dataset; invalid values are dropped (the default applies). */
export function parseConfig(d: Record<string, string | undefined>): BannerConfig {
  const c: BannerConfig = {};
  for (const k of ['bg', 'text', 'accent', 'onAccent', 'link'] as const) {
    const v = d[k]?.trim();
    if (v && isColor(v)) c[k] = v;
  }
  const font = d.font?.trim();
  if (font && isFont(font)) c.font = font;
  if (d.radius && /^\d{1,2}$/.test(d.radius)) c.radius = Math.min(24, Number(d.radius));
  c.position = pick(d.position, ['bottom-right', 'bottom-left', 'bottom', 'top', 'center'] as const);
  c.size = pick(d.size, ['compact', 'normal', 'large'] as const);
  c.theme = pick(d.theme, ['auto', 'light', 'dark'] as const);
  c.lang = pick(d.lang, ['en', 'fr', 'es', 'de', 'it', 'pt', 'nl', 'pl', 'ru', 'tr', 'ar', 'hi', 'zh', 'ja', 'ko', 'id', 'vi'] as const);
  if (d.logo === 'off') c.logo = false;
  const intro = d.intro?.replace(/\s+/g, ' ').trim();
  if (intro) c.intro = intro.slice(0, 80);
  c.yes = pick(d.yes, YES_LABELS);
  c.no = pick(d.no, NO_LABELS);
  if (d.ads === '1' || d.ads === 'on') c.ads = true;
  else if (d.ads === 'none') c.noAds = true;
  for (const k of Object.keys(c) as (keyof BannerConfig)[]) if (c[k] === undefined) delete c[k];
  return c;
}

/** CSS custom properties for the banner host. Only call with a parsed (validated) config. */
export function cssVars(c: BannerConfig): Record<string, string> {
  const v: Record<string, string> = {};
  if (c.bg) v['--pagewatt-bg'] = c.bg;
  if (c.text) v['--pagewatt-text'] = c.text;
  if (c.accent) { v['--pagewatt-accent'] = c.accent; v['--pagewatt-bar'] = c.accent; }
  if (c.onAccent) v['--pagewatt-on-accent'] = c.onAccent;
  if (c.link) { v['--pagewatt-link'] = c.link; v['--pagewatt-focus'] = c.link; }
  if (c.font) v['--pagewatt-font'] = c.font;
  if (c.radius !== undefined) v['--pagewatt-radius'] = `${c.radius}px`;
  return v;
}

/** The data-* attributes for a config, in snippet order (the dashboard's customizer writes these). */
export function toAttributes(c: BannerConfig): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const add = (k: string, v: string | number | undefined) => { if (v !== undefined && v !== '') out.push([k, String(v)]); };
  add('data-bg', c.bg); add('data-text', c.text); add('data-accent', c.accent); add('data-on-accent', c.onAccent); add('data-link', c.link);
  add('data-font', c.font); add('data-radius', c.radius);
  if (c.position !== 'bottom-right') add('data-position', c.position);
  if (c.size !== 'normal') add('data-size', c.size);
  if (c.theme !== 'auto') add('data-theme', c.theme);
  if (c.logo === false) add('data-logo', 'off');
  add('data-lang', c.lang); add('data-intro', c.intro);
  if (c.yes !== 'lend') add('data-yes', c.yes);
  if (c.no !== 'no') add('data-no', c.no);
  if (c.ads) add('data-ads', '1');
  else if (c.noAds) add('data-ads', 'none');
  return out;
}
