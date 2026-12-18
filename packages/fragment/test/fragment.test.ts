import { describe, expect, it } from 'vitest';
import { fragmentInputProblems } from '@pagewatt/spec';
import { fragmentDocs, pseudonymize, restore, restoreText, spacing, split } from '../src/index.ts';
import { CORPUS, leakage } from '../bench/corpus.ts';

describe('pseudonymize', () => {
  it('replaces contact data, names, organizations and numbers', () => {
    const t = 'Dear Mr Jean Dupont, your invoice 2024-117 from Acme Corp is due. Call +33 6 12 34 56 78 or write to jean.dupont@example.fr. Visit https://acme.example/pay.';
    const { text, map } = pseudonymize(t);
    for (const s of ['Jean', 'Dupont', 'Acme', '2024-117', '12 34', 'jean.dupont@', 'https://']) expect(text).not.toContain(s);
    expect(text).toMatch(/^Dear Mr \[PERSON_1\], your invoice \[NUM_1\] from \[ORG_1\] is due\./);
    expect(restoreText(text, map)).toBe(t);
  });
  it('catches name parts later (each part its own placeholder, so restoring is exact)', () => {
    const { text } = pseudonymize('Marie Curie won. Curie then taught in Paris.');
    expect(text).toBe('[NAME_1] won. [NAME_3] then taught in [NAME_4].');
  });
  it("uses the customer's entity list and keep list", () => {
    const { text } = pseudonymize('project bluebird ships with PageWatt in Lyon', { entities: ['Project Bluebird'], keep: ['PageWatt'] });
    expect(text).toBe('[ENTITY_1] ships with PageWatt in [NAME_1]');
  });
  it('restores placeholders that a model slightly changed', () => {
    const { map } = pseudonymize('Marie Curie');
    expect(restoreText('Hello [ NAME_1 ] and [NAME 1]', map)).toBe('Hello Marie Curie and Marie Curie');
  });
});

describe('fragmentDocs and restore', () => {
  const docs = Array.from({ length: 6 }, (_, i) => ({ id: `d${i}`, text: CORPUS.map(c => c.text).slice(i * 3, i * 3 + 6).join(' ') }));
  it('round-trips: pseudonymize, split, shuffle, restore gives the original text back', () => {
    const { inputs, key } = fragmentDocs(docs, { maxChars: 200 });
    expect(inputs.every(x => x.input.length <= 200)).toBe(true);
    const out = restore(key, inputs.map(x => ({ ref: x.ref, output: x.input }))); // identity task
    out.forEach((d, i) => expect(d.text).toBe(docs[i]!.text.replace(/\s+/g, ' ').trim()));
    expect(out.every(d => d.missing === 0)).toBe(true);
  });
  it('spreads fragments of one document apart and uses random refs', () => {
    const { inputs, key } = fragmentDocs(docs, { maxChars: 120 });
    expect(spacing(inputs, key)).toBeGreaterThanOrEqual(2);
    expect(inputs.every(x => /^[0-9a-f]{18}$/.test(x.ref))).toBe(true);
  });
  it('produces inputs the platform accepts for a fragmented job', () => {
    const { inputs } = fragmentDocs(docs, { maxChars: 300 });
    expect(fragmentInputProblems(inputs, { format: 'pagewatt/pseudo@1', max_chars: 300 })).toEqual([]);
  });
  it('restores placeholders inside JSON outputs, leaves vectors alone', () => {
    const { inputs, key } = fragmentDocs([{ id: 'a', text: 'Marie Curie lives here.' }]);
    const [r] = restore(key, [{ ref: inputs[0]!.ref, output: { entities: [{ word: '[NAME_1]' }], v: [0.1, 0.2] } }]);
    expect(r!.outputs[0]).toEqual({ entities: [{ word: 'Marie Curie' }], v: [0.1, 0.2] });
  });
  it('splits long sentences at spaces', () => {
    expect(split('word '.repeat(100), 50).every(p => p.length <= 50)).toBe(true);
  });
});

describe('leakage on the test corpus', () => {
  it('heuristics alone hide most annotated entities; with the entity list, almost all', () => {
    const plain = leakage();
    const listed = leakage(true);
    console.log(`leakage: ${(plain.rate * 100).toFixed(1)}% of ${plain.total} entities survive (heuristics), ${(listed.rate * 100).toFixed(1)}% with the entity list; by kind:`, plain.byKind);
    expect(plain.rate).toBeLessThan(0.15);
    expect(listed.rate).toBeLessThan(0.02);
  });
});
