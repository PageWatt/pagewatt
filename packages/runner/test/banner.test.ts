import { describe, expect, it } from 'vitest';
import { cssVars, isColor, isFont, parseConfig, toAttributes } from '../src/style.ts';
import { emit, hasCookie, INLINE_SNIPPET, modeOf, writeChoice, type LendState } from '../src/lend.ts';

describe('banner values', () => {
  it('accepts plain colors', () => {
    for (const c of ['#fff', '#12ab34', '#12ab34cc', 'rebeccapurple', 'rgb(10, 20, 30)', 'hsl(210 40% 50% / .5)', 'oklch(70% 0.1 200)']) expect(isColor(c), c).toBe(true);
  });
  it('rejects anything that could break out of a CSS value', () => {
    for (const c of ['red;}body{display:none', 'url(x)', 'var(--x)', 'rgb(1,2,3));x:y', '#ggg', 'expression(alert(1))', '"red"', 'red\\;']) expect(isColor(c), c).toBe(false);
  });
  it('accepts font-family lists only', () => {
    expect(isFont('Georgia, "Times New Roman", serif')).toBe(true);
    expect(isFont("'Inter', system-ui, sans-serif")).toBe(true);
    for (const f of ['Arial; color: red', 'x}y', '"a"b', 'url(a)', 'a'.repeat(130), '"unterminated']) expect(isFont(f), f).toBe(false);
  });
  it('parses a snippet dataset and drops invalid values', () => {
    const c = parseConfig({ bg: '#000', text: 'red;}', font: 'Georgia, serif', radius: '40', position: 'top', size: 'huge', theme: 'dark',
      logo: 'off', lang: 'fr', intro: '  Support   Example.org without ads  ', yes: 'mine-crypto', no: 'later', ads: '1' });
    expect(c).toEqual({ bg: '#000', font: 'Georgia, serif', radius: 24, position: 'top', theme: 'dark', logo: false, lang: 'fr',
      intro: 'Support Example.org without ads', no: 'later', ads: true });
    expect(cssVars(c)).toEqual({ '--pagewatt-bg': '#000', '--pagewatt-font': 'Georgia, serif', '--pagewatt-radius': '24px' });
    expect(parseConfig({ intro: 'x'.repeat(200) }).intro).toHaveLength(80);
  });
  it('round-trips through data-* attributes', () => {
    const c = parseConfig({ accent: '#e11d48', position: 'bottom-left', ads: '1', yes: 'lend-ads' });
    const back = Object.fromEntries(toAttributes(c).map(([k, v]) => [k.slice(5).replace(/-(\w)/g, (_, x: string) => x.toUpperCase()), v]));
    expect(parseConfig(back)).toEqual(c);
  });
  it('accepts a centered popup position', () => {
    expect(parseConfig({ position: 'center' }).position).toBe('center');
    expect(toAttributes(parseConfig({ position: 'center' }))).toContainEqual(['data-position', 'center']);
  });
});

/** A document stand-in: cookie writes are recorded, the class list is a Set. */
function fakeDoc() {
  const classes = new Set<string>();
  const doc = Object.assign(new EventTarget(), {
    writes: [] as string[], jar: '',
    documentElement: { classList: { toggle: (c: string, on?: boolean) => { if (on) classes.add(c); else classes.delete(c); return !!on; } } }
  });
  Object.defineProperty(doc, 'cookie', {
    get: () => doc.jar,
    set: (v: string) => { doc.writes.push(v); doc.jar = v.startsWith('pagewatt_lend=1') ? 'pagewatt_lend=1' : ''; }
  });
  return { doc: doc as typeof doc & { cookie: string }, classes };
}

describe('lend compute instead of ads', () => {
  it('sets and clears the preference cookie and the html class', () => {
    const { doc, classes } = fakeDoc();
    writeChoice(doc, true, true);
    expect(doc.writes[0]).toBe('pagewatt_lend=1; Max-Age=15552000; Path=/; SameSite=Lax; Secure');
    expect(hasCookie(doc.cookie)).toBe(true);
    expect(classes.has('pagewatt-lending')).toBe(true);
    writeChoice(doc, false, false);
    expect(doc.writes[1]).toBe('pagewatt_lend=; Max-Age=0; Path=/; SameSite=Lax');
    expect(hasCookie(doc.cookie)).toBe(false);
    expect(classes.has('pagewatt-lending')).toBe(false);
  });
  it('reads the cookie among others, and nothing else', () => {
    expect(hasCookie('a=1; pagewatt_lend=1; b=2')).toBe(true);
    expect(hasCookie('pagewatt_lend=10')).toBe(false);
    expect(hasCookie('xpagewatt_lend=1')).toBe(false);
  });
  it('fires events with the state as detail', () => {
    const { doc } = fakeDoc();
    const got: Array<[string, LendState]> = [];
    for (const n of ['ready', 'lend', 'stop']) doc.addEventListener(`pagewatt:${n}`, e => got.push([n, (e as CustomEvent<LendState>).detail]));
    emit(doc, 'lend', { lending: true, since: 1, mode: 'active' });
    emit(doc, 'stop', { lending: false, since: null, mode: 'off' });
    expect(got).toEqual([['lend', { lending: true, since: 1, mode: 'active' }], ['stop', { lending: false, since: null, mode: 'off' }]]);
  });
  it('maps runner states to modes', () => {
    expect(['working', 'loading', 'resting', 'hidden', 'waiting', 'paused'].map(modeOf)).toEqual(['active', 'active', 'idle', 'idle', 'idle', 'paused']);
  });
  it('keeps the inline head snippet under 300 bytes', () => {
    expect(new TextEncoder().encode(INLINE_SNIPPET).length).toBeLessThan(300);
  });
});

describe("the visitor's limit", () => {
  it('is labeled in every language of the banner', async () => {
    const { readFileSync } = await import('node:fs');
    const { LANGS, fromFile } = await import('../src/ui.ts');
    for (const lang of LANGS.filter(l => l !== 'en')) {
      const f = JSON.parse(readFileSync(new URL(`../i18n/${lang}.json`, import.meta.url), 'utf8'));
      expect(fromFile(f).limit, lang).toBeTruthy();
      expect(f.points, lang).toHaveLength(5);
    }
  });
});

describe('donated math work', () => {
  it('is named in every language of the banner, with the project and that nobody is paid', async () => {
    const { readFileSync } = await import('node:fs');
    const { LANGS, fromFile } = await import('../src/ui.ts');
    for (const lang of LANGS.filter(l => l !== 'en')) {
      const f = JSON.parse(readFileSync(new URL(`../i18n/${lang}.json`, import.meta.url), 'utf8'));
      expect(f.math, lang).toMatch(/^GIMPS[ （(]/);
      expect(fromFile(f).math, lang).toContain('Great Internet Mersenne Prime Search');
    }
  });
});

describe('sites that show no ads', () => {
  it('get an opening sentence without ads in every language', async () => {
    const { readFileSync } = await import('node:fs');
    const { LANGS, fromFile } = await import('../src/ui.ts');
    const { parseConfig } = await import('../src/style.ts');
    expect(parseConfig({ ads: 'none' })).toEqual({ noAds: true });
    for (const lang of LANGS.filter(l => l !== 'en')) {
      const f = JSON.parse(readFileSync(new URL(`../i18n/${lang}.json`, import.meta.url), 'utf8'));
      expect(f.plainGpu, lang).toBeTruthy();
      expect(f.plainCpu, lang).toBeTruthy();
      expect(fromFile(f).plain(true), lang).not.toBe(fromFile(f).lead(true));
    }
  });
});

describe('work for another site', () => {
  it('names the sites the work is for, in every language', async () => {
    const { readFileSync } = await import('node:fs');
    const { LANGS, fromFile } = await import('../src/ui.ts');
    for (const lang of LANGS.filter(l => l !== 'en')) {
      const f = JSON.parse(readFileSync(new URL(`../i18n/${lang}.json`, import.meta.url), 'utf8'));
      expect(f.helps, lang).toContain('{sites}');
      expect(f.helps, lang).toContain('{what}');
      expect(fromFile(f).helps('image text to text', 'artworks.pagewatt.com', ''), lang).toContain('artworks.pagewatt.com');
    }
  });
});
