import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { JobSpec } from '@pagewatt/spec';
import { memoryDb } from './helpers.ts';
import { checkDomain } from '../src/domain.ts';
import { extractPage, onDomain, parseSitemap } from '../src/extract.ts';
import { normalizeDomain, normalizeEmail, Owners } from '../src/owners.ts';
import { Queue, type Sql } from '../src/queue.ts';
import { sign } from '../src/webhook.ts';

const example = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../../packages/spec/examples', name + '.job.json'), 'utf8'));

function memorySql(): Sql {
  const db = new DatabaseSync(':memory:');
  return { exec(q, ...p) { const st = db.prepare(q); return (/^\s*SELECT/i.test(q) ? st.all(...p) : (st.run(...p), [])) as any[]; } };
}

describe('reading pages', () => {
  it('keeps the main text and drops menus, scripts and footers', () => {
    const html = `<html><head><title>Site · Tide tables</title><script>var x = "<p>no</p>";</script></head><body>
      <nav><a href="/">Home</a> <a href="/about">About</a></nav>
      <main><h1>Tide tables &amp; harbor hours</h1><p>The harbor opens at <b>six</b>.</p><!-- hidden --><p>Boats leave&nbsp;hourly.</p>
      <aside>Related: lighthouses</aside></main><footer>© 2026</footer></body></html>`;
    expect(extractPage(html)).toEqual({ title: 'Tide tables & harbor hours', paragraphs: ['Tide tables & harbor hours', 'The harbor opens at six .', 'Boats leave hourly.'] });
  });
  it('reads only the article text of a MediaWiki page (Vector 2022 skin, MediaWiki 1.43 markup)', () => {
    const html = `<!DOCTYPE html><html class="client-nojs" lang="en" dir="ltr"><head><meta charset="UTF-8"><title>Harbor lights - Coastwiki</title>
<script>(RLQ=window.RLQ||[]).push(function(){});</script></head><body class="skin-vector">
<a class="mw-jump-link" href="#bodyContent">Jump to content</a>
<div class="vector-header-container"><header class="vector-header mw-header"><form id="searchform"><input name="search"></form></header></div>
<div class="mw-page-container"><div class="mw-content-container"><main id="content" class="mw-body">
<header class="mw-body-header vector-page-titlebar"><h1 id="firstHeading" class="firstHeading mw-first-heading"><span class="mw-page-title-main">Harbor lights</span></h1></header>
<div class="vector-page-toolbar"><div id="right-navigation"><nav aria-label="Views">Read Edit View history</nav>
<div class="vector-dropdown"><input type="checkbox" class="vector-dropdown-checkbox"><label class="vector-dropdown-label"><span>Tools</span></label></div></div></div>
<div id="bodyContent" class="vector-body"><div class="vector-body-before-content"><div class="mw-indicators"></div><div id="siteSub" class="noprint">From Coastwiki</div></div>
<div id="mw-content-text" class="mw-body-content"><div class="mw-content-ltr mw-parser-output" lang="en" dir="ltr"><p>The <b>harbor lights</b> guide boats home.<sup id="cite_ref-1" class="reference"><a href="#cite_note-1"><span class="cite-bracket">&#91;</span>1<span class="cite-bracket">&#93;</span></a></sup>
</p><div id="toc" class="toc" role="navigation"><input type="checkbox" role="button" id="toctogglecheckbox" class="toctogglecheckbox" style="display:none" /><div class="toctitle"><h2 id="mw-toc-heading">Contents</h2></div>
<ul><li class="toclevel-1"><a href="#History"><span class="tocnumber">1</span> <span class="toctext">History</span></a></li></ul></div>
<div class="mw-heading mw-heading2"><h2 id="History">History</h2><span class="mw-editsection"><span class="mw-editsection-bracket">[</span><a href="/index.php?title=Harbor_lights&amp;action=edit&amp;section=1"><span>edit</span></a><span class="mw-editsection-bracket">]</span></span></div>
<p>The first lamp was lit in 1820, <span class="nowrap">two miles</span> out.
</p><div class="thumb tright"><div class="thumbinner"><img src="/images/lamp.jpg" alt="" class="mw-file-element"><div class="thumbcaption">The old lamp.</div></div></div>
<div class="navbox" role="navigation"><table><tr><td><div>Lighthouses · Buoys</div></td></tr></table></div>
<div class="mw-references-wrap"><ol class="references"><li id="cite_note-1"><span class="mw-cite-backlink"><a href="#cite_ref-1">↑</a></span> <span class="reference-text">Harbor records, 1820.</span></li></ol></div>
<!-- NewPP limit report --></div></div>
<div class="printfooter">Retrieved from "<a href="https://coast.example/index.php?title=Harbor_lights&amp;oldid=12">https://coast.example/index.php?title=Harbor_lights&amp;oldid=12</a>"</div>
<div id="catlinks" class="catlinks"><div class="mw-normal-catlinks"><a href="/wiki/Special:Categories">Category</a>: <ul><li><a href="/wiki/Category:Lights">Lights</a></li></ul></div></div>
</div></main></div></div>
<div class="mw-footer-container"><footer id="footer" class="mw-footer"><ul id="footer-places"><li><a href="#" class="pagewatt-lend">Lend compute</a></li></ul></footer></div>
</body></html>`;
    expect(extractPage(html)).toEqual({
      title: 'Harbor lights',
      paragraphs: ['The harbor lights guide boats home.', 'History', 'The first lamp was lit in 1820, two miles out.', 'The old lamp.']
    });
  });
  it('reads a Wikipedia article below its page indicators, and past HTML held in data-mw attributes', () => {
    const html = `<html><head><title>Harbor - Wikipedia</title></head><body><main>
<h1 id="firstHeading">Harbor</h1><div class="mw-indicators"><div id="mw-indicator-coordinates" class="mw-indicator"><div class="mw-parser-output">Coordinates: 19 N 81 W</div></div></div>
<div id="mw-content-text"><div class="mw-content-ltr mw-parser-output" lang="en">
<div class="shortdescription noprint" data-mw='{"parts":[{"template":{"params":{"map":{"wt":"<div>x</div><br/>\\"Tossed\\""}}}}]}'>Sheltered water</div>
<p>A harbor shelters ships.</p><p data-mw="{&quot;a&quot;:1}">Many have a lighthouse.</p></div></div></main></body></html>`;
    expect(extractPage(html)).toEqual({ title: 'Harbor', paragraphs: ['A harbor shelters ships.', 'Many have a lighthouse.'] });
  });
  it('reads sitemaps and sitemap indexes', () => {
    expect(parseSitemap('<urlset><url><loc>https://a.org/x</loc></url><url><loc> https://a.org/y?a=1&amp;b=2 </loc></url></urlset>').pages)
      .toEqual(['https://a.org/x', 'https://a.org/y?a=1&b=2']);
    expect(parseSitemap('<sitemapindex><sitemap><loc>https://a.org/s1.xml</loc></sitemap></sitemapindex>').sitemaps).toEqual(['https://a.org/s1.xml']);
  });
  it('only accepts https URLs on the domain or its subdomains', () => {
    expect(onDomain('https://blog.a.org/p', 'a.org')).toBe(true);
    expect(onDomain('https://evil-a.org/p', 'a.org')).toBe(false);
    expect(onDomain('http://a.org/p', 'a.org')).toBe(false);
  });
});

describe('sitemap jobs', () => {
  const site: Record<string, string> = {
    'https://tales.example/sitemap.xml': '<sitemapindex><sitemap><loc>https://tales.example/s2.xml</loc></sitemap></sitemapindex>',
    'https://tales.example/s2.xml': `<urlset>${['a', 'b', 'c'].map(p => `<url><loc>https://tales.example/${p}</loc></url>`).join('')}<url><loc>https://other.example/x</loc></url></urlset>`,
    'https://tales.example/a': '<main><h1>The Fox</h1><p>A fox saw grapes.</p></main>',
    'https://tales.example/b': `<main><h1>Long</h1>${Array.from({ length: 30 }, (_, i) => `<p>${'word '.repeat(20)}sentence ${i}.</p>`).join('')}</main>`
  };
  const fetched: string[] = [];
  const fetchText = async (u: string) => { fetched.push(u); return site[u] ?? null; };

  it('reads the site in steps, then becomes active with one task per passage', async () => {
    const q = new Queue(memorySql());
    const out = await q.createSitemapJob(example('embed-minilm'), 'https://tales.example/sitemap.xml', 'tales.example');
    if (!('id' in out)) throw new Error(out.errors.join());
    expect(q.status(out.id)!.state).toBe('preparing');
    expect(q.lease({ site: 't', contributor: 'aaaaaaaaaaaaaaaa', device: { backends: ['wasm'], cap: 30, memoryGB: 8 } }).lease).toBeNull();
    let steps = 0;
    while (await q.crawlStep(fetchText, 2)) steps++;
    expect(steps).toBeGreaterThan(1);
    expect(fetched).not.toContain('https://other.example/x');
    const st = q.status(out.id)!;
    expect(st).toMatchObject({ state: 'active', pages: { found: 3, read: 2, skipped: 1 } });
    expect(st.tasks).toBe(6); // 1 passage for /a; /b's 30 paragraphs of 22 words make 5 passages of ≤170 words
    const cat = q.catalog(out.id);
    expect(cat[0]).toEqual({ ref: 'https://tales.example/a#0', title: 'The Fox', url: 'https://tales.example/a', text: 'The Fox A fox saw grapes.' });
  });

  it('refuses a sitemap outside the domain, and fails a job with no readable pages', async () => {
    const q = new Queue(memorySql());
    expect(await q.createSitemapJob(example('embed-minilm'), 'https://other.example/sitemap.xml', 'tales.example')).toHaveProperty('errors');
    const out = await q.createSitemapJob(example('embed-minilm'), 'https://tales.example/none.xml', 'tales.example') as { id: string };
    while (await q.crawlStep(fetchText)) { /* read */ }
    expect(q.status(out.id)).toMatchObject({ state: 'failed', error: expect.stringMatching(/No readable pages/) });
  });
});

describe('known answers grow from agreeing results', () => {
  it('a verified duplicate becomes a known answer that catches a later cheater', async () => {
    let i = 0;
    const q = new Queue(memorySql(), () => 1e6, () => [0, 0.99][i++ % 2]!, 0);
    const vec = (s: string) => Array.from({ length: 8 }, (_, k) => Math.sin(s.length * (k + 1)));
    const { id } = await q.createJob({ spec: example('embed-minilm'), inputs: Array.from({ length: 60 }, (_, k) => ({ ref: `r${k}`, input: `passage ${'x'.repeat(k)}` })) }) as { id: string };
    const work = (who: string, f: (s: string) => unknown) => {
      const l = q.lease({ site: 't', contributor: who.padEnd(16, '0'), device: { backends: ['wasm'], cap: 30, memoryGB: 8 } });
      if (l.lease) q.submit({ site: 't', lease: l.lease, contributor: who.padEnd(16, '0'), busySeconds: 1, results: l.tasks.map(t => ({ id: t.id, output: f(t.input) })) });
      return l.lease ? l.tasks.length : 0;
    };
    for (let r = 0; r < 6; r++) { work('alice', vec); work('bob', vec); } // leaves work for the cheater
    expect(q.status(id)!.verified).toBeGreaterThan(0);
    // A cheater now meets those grown answers (random() alternates, so known answers are drawn often).
    for (let r = 0; r < 10; r++) work('mallory', () => Array.from({ length: 8 }, () => Math.random()));
    expect(q.contributorInfo('mallory'.padEnd(16, '0')).banned).toBe(1);
  });
});

describe('owners', () => {
  it('normalizes emails and domains', () => {
    expect(normalizeEmail('  Ada@Example.ORG ')).toBe('ada@example.org');
    expect(normalizeEmail('nope')).toBeNull();
    expect(normalizeDomain('https://Blog.Example.com/posts?x=1')).toBe('blog.example.com');
    for (const bad of ['localhost', '127.0.0.1', 'example', 'http://']) expect(normalizeDomain(bad)).toBeNull();
  });

  it('login links work once, expire, and are rate limited', async () => {
    let t = 1e9;
    const o = new Owners(memoryDb(), () => t);
    const link = await o.createLoginLink('ada@example.org') as { token: string };
    expect(await o.createLoginLink('ada@example.org')).toHaveProperty('error');
    expect(await o.useLoginLink(link.token)).toBe('ada@example.org');
    expect(await o.useLoginLink(link.token)).toBeNull();
    t += 61_000;
    const late = await o.createLoginLink('ada@example.org') as { token: string };
    t += 16 * 60_000;
    expect(await o.useLoginLink(late.token)).toBeNull();
  });

  it('sessions identify the owner; sites need verification; one verified owner per domain', async () => {
    const o = new Owners(memoryDb());
    const ada = await o.ownerFor('ada@example.org');
    expect((await o.ownerFor('ada@example.org')).id).toBe(ada.id);
    const session = await o.createSession(ada.id);
    expect((await o.sessionOwner(session))?.email).toBe('ada@example.org');
    expect(await o.sessionOwner('forged')).toBeNull();

    const site = await o.addSite(ada.id, 'https://www.tales.example/') as any;
    expect(site.id).toBe('tales-example');
    expect(await o.verifiedSite(site.id)).toBeNull();
    await o.markVerified(site);
    expect((await o.verifiedSite(site.id))?.domain).toBe('www.tales.example');
    expect((await o.verifiedSite(site.id))?.consent_reset).toBe(0); // nobody has been asked again yet
    await o.resetConsent(site.id, 1_798_000_000_000);
    expect((await o.verifiedSite(site.id))?.consent_reset).toBe(1_798_000_000_000);

    const bob = await o.ownerFor('bob@example.org');
    expect(await o.addSite(bob.id, 'www.tales.example')).toEqual({ error: expect.stringMatching(/already verified/) });
    const other = await o.addSite(bob.id, 'tales.example') as any;
    expect(other.id).toBe('tales-example-2');
  });

  it('API keys are shown once, stored hashed, and revocable', async () => {
    const o = new Owners(memoryDb());
    const { key, prefix } = await o.createApiKey('tales-example', 'CI');
    expect(key).toMatch(/^pw_/);
    expect(await o.apiKeySite(key)).toBe('tales-example');
    expect(await o.apiKeySite(key + 'x')).toBeNull();
    await o.revokeApiKey('tales-example', prefix);
    expect(await o.apiKeySite(key)).toBeNull();
  });
});

describe('domain verification', () => {
  const answer = (txt: string[] | null, file: string | null): typeof fetch => (async (u: string) => {
    if (String(u).startsWith('https://cloudflare-dns.com')) return new Response(JSON.stringify({ Answer: (txt ?? []).map(d => ({ data: `"${d}"` })) }));
    return file === null ? new Response('', { status: 404 }) : new Response(file);
  }) as typeof fetch;
  it('accepts the DNS record or the file', async () => {
    expect(await checkDomain('a.org', 'tok', answer(['pagewatt-verify=tok'], null))).toMatchObject({ ok: true, method: 'dns' });
    expect(await checkDomain('a.org', 'tok', answer([], 'pagewatt-verify=tok\n'))).toMatchObject({ ok: true, method: 'file' });
    expect(await checkDomain('a.org', 'tok', answer(['pagewatt-verify=other'], 'pagewatt-verify=tokx'))).toMatchObject({ ok: false });
  });
});

describe('webhooks', () => {
  it('signs timestamp and body with HMAC-SHA256', async () => {
    // Reference value: echo -n "1700000000.{}" | openssl dgst -sha256 -hmac whsec_test
    expect(await sign('whsec_test', 1700000000, '{}')).toMatch(/^[0-9a-f]{64}$/);
    expect(await sign('whsec_test', 1700000000, '{}')).not.toBe(await sign('whsec_test', 1700000001, '{}'));
  });
});
