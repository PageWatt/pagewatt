import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { encodeGenerateInput, type JobSpec } from '@pagewatt/spec';
import { answerOf, loadTask, type TransformersModule } from '../src/index.ts';

const job = (name: string): JobSpec =>
  JSON.parse(readFileSync(join(import.meta.dirname, '../../spec/examples', name + '.job.json'), 'utf8'));

function fakeLlm(answer: (messages: any[]) => string) {
  const pipe = Object.assign(vi.fn(async (messages: any[]) => [{ generated_text: [...messages, { role: 'assistant', content: answer(messages) }] }]), {
    tokenizer: Object.assign((t: string) => ({ input_ids: { dims: [1, t.split(' ').length] } }), {
      apply_chat_template: (m: any[]) => m.map(x => x.content).join(' ')
    })
  });
  const create = vi.fn(async () => pipe);
  return { tf: { env: { allowLocalModels: false, useBrowserCache: true }, pipeline: create } as unknown as TransformersModule, pipe, create };
}

describe('preset generate', () => {
  it('renders the template, decodes greedily and returns the text', async () => {
    const { tf, pipe, create } = fakeLlm(() => '  A short summary.  ');
    const t = await loadTask(tf, job('generate-qwen2.5-0.5b'), 'webgpu');
    expect(create).toHaveBeenCalledWith('text-generation', 'onnx-community/Qwen2.5-0.5B-Instruct', expect.objectContaining({ dtype: 'q4f16', device: 'webgpu' }));
    const out = await t.run([encodeGenerateInput({ text: 'Page body.', title: 'My page' })]);
    expect(out).toEqual(['A short summary.']);
    const [messages, opts] = pipe.mock.calls[0]! as unknown as [any[], any];
    expect(messages[0].content).toContain('Title: My page');
    expect(messages[0].content).toContain('Page body.');
    expect(opts).toEqual({ max_new_tokens: 120, do_sample: false, return_full_text: false });
    expect(t.units([encodeGenerateInput({ text: 'abcd', title: 'x' })])).toBe(4);
  });
  it('label mode returns the exact label and fails on other answers', async () => {
    const { tf } = fakeLlm(m => (m[0].content.includes('stars') ? 'Science.' : 'dunno'));
    const t = await loadTask(tf, job('classify-qwen2.5-0.5b'), 'webgpu');
    expect(await t.run(['About stars.'])).toEqual(['science']);
    await expect(t.run(['Something else.'])).rejects.toThrow(/labels/);
  });
  it('json mode parses and checks the schema', async () => {
    const { tf } = fakeLlm(() => '```json\n{"meta_description":"d","language":"en","topics":["x"]}\n```');
    const t = await loadTask(tf, job('extract-qwen2.5-0.5b'), 'webgpu');
    expect(await t.run(['text'])).toEqual([{ meta_description: 'd', language: 'en', topics: ['x'] }]);
  });
  it('reads plain string answers too', () => {
    expect(answerOf([{ generated_text: 'hi' }])).toBe('hi');
    expect(() => answerOf([{}])).toThrow();
  });
});
