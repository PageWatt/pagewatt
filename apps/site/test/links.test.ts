import { describe, expect, it } from 'vitest';
import { externalLinks, isExternal } from '../src/links.ts';

describe('external links', () => {
  it('opens addresses outside pagewatt.com in a new tab', () => {
    expect(isExternal('https://github.com/PageWatt/pagewatt')).toBe(true);
    expect(isExternal('https://www.npmjs.com/package/x')).toBe(true);
    expect(isExternal('https://notpagewatt.com/')).toBe(true);
    expect(isExternal('https://pagewatt.com/docs/')).toBe(false);
    expect(isExternal('https://dashboard.pagewatt.com/')).toBe(false);
    expect(isExternal('/docs/')).toBe(false);
    expect(isExternal('mailto:x@example.org')).toBe(false);
    const html = '<a href="https://github.com/PageWatt">GitHub</a> <a href="/why/">Why</a> <a class="b" href="https://www.mersenne.org/" target="_self">GIMPS</a>';
    expect(externalLinks(html)).toBe('<a href="https://github.com/PageWatt" target="_blank" rel="noopener">GitHub</a> <a href="/why/">Why</a> <a class="b" href="https://www.mersenne.org/" target="_self">GIMPS</a>');
  });
});
