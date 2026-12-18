import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkGenerated, decodeGenerateInput, encodeGenerateInput, fitsDevice, generateMessages, generateParams, outputKind,
  parseGenerated, parseSchema, renderPrompt, sameGenerated, taskPrice, validateJob, type JobSpec
} from '../src/index.ts';

const load = (f: string) => JSON.parse(readFileSync(join(import.meta.dirname, '..', 'examples', f), 'utf8')) as JobSpec;
const summary = load('generate-qwen2.5-0.5b.job.json');
const classify = load('classify-qwen2.5-0.5b.job.json');
const extract = load('extract-qwen2.5-0.5b.job.json');
const errs = (j: unknown) => validateJob(j).errors;
const withParams = (j: JobSpec, params: Record<string, unknown>, kind?: string) => {
  const c = structuredClone(j) as any; c.params = params; if (kind) c.output.kind = kind; return c;
};

describe('generate job validation', () => {
  it('accepts the three examples', () => {
    for (const j of [summary, classify, extract]) expect(errs(j)).toEqual([]);
    expect(outputKind(extract)).toBe('json');
    expect(outputKind(classify)).toBe('text');
  });
  it('requires a {text} slot and refuses unknown slots', () => {
    expect(errs(withParams(summary, { prompt: 'Summarize {title}', output: 'text' })).join()).toMatch(/must contain \{text\}/);
    expect(errs(withParams(summary, { prompt: '{text} {secret}', output: 'text' })).join()).toMatch(/unknown slot \{secret\}/);
  });
  it('refuses sampling, unknown params and code-like options', () => {
    expect(errs(withParams(summary, { prompt: '{text}', output: 'text', do_sample: true })).join()).toMatch(/do_sample/);
    expect(errs(withParams(summary, { prompt: '{text}', output: 'text', temperature: 0.7 })).join()).toMatch(/params.temperature/);
    expect(errs(withParams(summary, { prompt: '{text}', output: 'text', max_new_tokens: 5000 })).join()).toMatch(/max_new_tokens/);
  });
  it('checks labels and output kind', () => {
    expect(errs(withParams(classify, { prompt: '{text}', output: 'label', labels: ['a'] })).join()).toMatch(/2 to 50/);
    expect(errs(withParams(classify, { prompt: '{text}', output: 'label', labels: ['Yes', 'yes!'] })).join()).toMatch(/must differ/);
    expect(errs(withParams(classify, { prompt: '{text}', output: 'label', labels: ['a', 'b'] }, 'json')).join()).toMatch(/output.kind/);
  });
  it('accepts only the schema subset', () => {
    expect(parseSchema('{"type":"object","properties":{"a":{"type":"object"}}}').errors.join()).toMatch(/type/);
    expect(parseSchema('{"type":"object","properties":{"a":{"type":"string","pattern":"x"}}}').errors.join()).toMatch(/pattern/);
    expect(parseSchema('{"type":"object","properties":{"a":{"type":"string"}},"required":["b"]}').errors.join()).toMatch(/required/);
    expect(parseSchema('not json').errors.join()).toMatch(/not valid JSON/);
  });
});

describe('prompts and inputs', () => {
  it('fills slots once, without expanding slots inside page text', () => {
    expect(renderPrompt('T: {title} / {text}', { text: 'has {title} inside', title: 'X' })).toBe('T: X / has {title} inside');
    expect(renderPrompt('{url}|{text}', { text: 'a' })).toBe('|a');
  });
  it('round-trips the input envelope and leaves plain text alone', () => {
    const s = encodeGenerateInput({ text: 'hello', title: 'T', url: 'https://a.org/x' });
    expect(decodeGenerateInput(s)).toEqual({ text: 'hello', title: 'T', url: 'https://a.org/x' });
    expect(encodeGenerateInput({ text: 'plain' })).toBe('plain');
    expect(decodeGenerateInput('{"text": not json')).toEqual({ text: '{"text": not json' });
  });
  it('adds the label list to the user message', () => {
    const m = generateMessages(generateParams(classify.params), { text: 'abc', title: 'T' });
    expect(m).toHaveLength(1);
    expect(m[0]!.content).toContain('abc');
    expect(m[0]!.content).toContain('history | science');
  });
});

describe('outputs', () => {
  const lp = generateParams(classify.params), jp = generateParams(extract.params), tp = generateParams(summary.params);
  it('maps label answers to the exact label, or refuses', () => {
    expect(parseGenerated(lp, ' Science.')).toBe('science');
    expect(parseGenerated(lp, 'Label: History')).toBe('history');
    expect(parseGenerated(lp, 'The topic is travel')).toBe('travel');
    expect(() => parseGenerated(lp, 'science or history')).toThrow(/not one of the labels/);
    expect(() => parseGenerated(lp, 'cooking')).toThrow();
  });
  it('extracts and validates JSON', () => {
    const v = parseGenerated(jp, 'Here you go: {"meta_description":"A page.","language":"en","topics":["a"]} done');
    expect(v).toEqual({ meta_description: 'A page.', language: 'en', topics: ['a'] });
    expect(() => parseGenerated(jp, '{"meta_description":"x","language":"klingon","topics":[]}')).toThrow(/schema/);
    expect(() => parseGenerated(jp, '{"meta_description":"x"}')).toThrow(/missing/);
    expect(() => parseGenerated(jp, 'no json')).toThrow();
  });
  it('checks submitted outputs strictly', () => {
    expect(checkGenerated(lp, 'science')).toBe(true);
    expect(checkGenerated(lp, 'Science')).toBe(false);
    expect(checkGenerated(jp, { meta_description: 'x', language: 'en', topics: [], extra: 1 })).toBe(false);
    expect(checkGenerated(tp, '')).toBe(false);
  });
  it('compares duplicates: exact labels and JSON fields, near text', () => {
    expect(sameGenerated(lp, 'science', 'science')).toBe(true);
    expect(sameGenerated(lp, 'science', 'history')).toBe(false);
    const a = { meta_description: 'x', language: 'en', topics: ['a', 'b'] };
    expect(sameGenerated(jp, a, { ...a })).toBe(true);
    expect(sameGenerated(jp, a, { ...a, topics: ['b', 'a'] })).toBe(false);
    expect(sameGenerated(tp, 'The cat sat on the mat today.', 'The cat sat on a mat today.')).toBe(true);
    expect(sameGenerated(tp, 'The cat sat on the mat.', 'A dog ran in the park.')).toBe(false);
  });
});

describe('pricing and device fit', () => {
  it('prices on input plus max_new_tokens', () => {
    const short = taskPrice(classify, 'x'.repeat(2000))!, long = taskPrice(summary, 'x'.repeat(2000))!;
    expect(short).toBeGreaterThan(0);
    expect(long).toBeGreaterThan(short); // 120 tokens vs 8
    expect(taskPrice(summary, encodeGenerateInput({ text: 'x'.repeat(2000), title: 'T' }))).toBe(long);
  });
  it('goes past the download budget only for browsers that already cached the model', () => {
    const dev = { memoryGB: 8, shaderF16: true };
    expect(fitsDevice(summary, 'webgpu', dev).ok).toBe(false); // 493 MB > 320 MB default budget
    expect(fitsDevice(summary, 'webgpu', { ...dev, cachedModels: [summary.model.id] }).ok).toBe(true);
    expect(fitsDevice(summary, 'webgpu', { ...dev, downloadBudgetMB: 600 }).ok).toBe(true);
    expect(fitsDevice(summary, 'webgpu', { memoryGB: 4, shaderF16: true, cachedModels: [summary.model.id] }).ok).toBe(false); // memory limit 400 MB
    expect(fitsDevice(summary, 'wasm', dev).ok).toBe(false); // GPU only
  });
});
