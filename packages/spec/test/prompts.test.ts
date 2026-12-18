import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROMPT_TEMPLATES, draftParams, proposeDraft, specFromDraft, type JobSpec } from '../src/index.ts';

const base = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'examples', 'generate-qwen2.5-0.5b.job.json'), 'utf8')) as JobSpec;
const source = { type: 'sitemap', url: 'https://example.org/sitemap.xml', extract: 'main-text' } as const;

describe('prompt templates and drafts', () => {
  it('every built-in template makes a valid job', () => {
    for (const t of PROMPT_TEMPLATES) expect(specFromDraft(base, t.draft, source).errors, t.id).toEqual([]);
  });
  it('appends the page when the instruction has no {text}', () => {
    expect(draftParams({ name: 'x', prompt: 'Say hi', output: 'text' }).prompt).toContain('{text}');
  });
  it('reports invalid drafts', () => {
    expect(specFromDraft(base, { name: 'x', prompt: '{text}', output: 'label', labels: ['a'] }, source).errors.join()).toMatch(/labels/);
  });
});

describe('proposeDraft (describe what you want)', () => {
  const ok = (d: string) => { const draft = proposeDraft(d); expect(specFromDraft(base, draft, source).errors, d).toEqual([]); return draft; };
  it('rating with a reason becomes JSON score + reason', () => {
    const d = ok('Rate how beginner-friendly this article is 1-5 and say why');
    expect(d.output).toBe('json');
    expect(JSON.parse(d.schema!).properties).toHaveProperty('reason');
  });
  it('classification with a list becomes a label job', () => {
    const d = ok('Classify each page as one of recipe, review, news or other');
    expect(d.output).toBe('label');
    expect(d.labels).toEqual(['recipe', 'review', 'news', 'other']);
  });
  it('lists as JSON become a JSON job', () => {
    const d = ok('For each page, list the products mentioned with name and price as JSON');
    expect(d.output).toBe('json');
    expect(Object.keys(JSON.parse(d.schema!).properties)).toEqual(['names', 'prices']);
  });
  it('anything else becomes a text job', () => {
    expect(ok('Write a tweet announcing this article').output).toBe('text');
    expect(ok('Translate into Spanish').output).toBe('text');
  });
});
