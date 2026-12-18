import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WEBLLM_LIBS, encodeGenerateInput, variants, type JobSpec } from '@pagewatt/spec';
import { answerOf, generateTaskFrom, loadTask, loadWebLlmGenerator, type TransformersModule, type WebLlmModule } from '../src/index.ts';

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

/** A stand-in for the WebLLM module: an OpenAI-style chat engine that answers with `answer`. */
function fakeWebLlm(answer: (messages: any[]) => string) {
  const create = vi.fn(async (req: any) => ({ choices: [{ message: { content: answer(req.messages) } }], usage: { prompt_tokens: 40, completion_tokens: 5 } }));
  const engine = { chat: { completions: { create } }, unload: vi.fn(async () => {}) };
  const CreateMLCEngine = vi.fn(async (_id: string, _config: Record<string, unknown>) => engine);
  return { mod: { CreateMLCEngine } as unknown as WebLlmModule, create, CreateMLCEngine };
}
const webllmTask = async (name: string, answer: (messages: any[]) => string) => {
  const f = fakeWebLlm(answer);
  const j = job(name);
  return { ...f, t: generateTaskFrom(await loadWebLlmGenerator(f.mod, j), j, 'webgpu') };
};

describe('preset generate on WebLLM (the built-in prompt models)', () => {
  it('loads the pinned MLC model with its reviewed library, renders the template, decodes greedily', async () => {
    const { t, create, CreateMLCEngine } = await webllmTask('generate-qwen2.5-0.5b', () => '  A short summary.  ');
    const [id, config] = CreateMLCEngine.mock.calls[0]! as unknown as [string, any];
    expect(id).toBe('Qwen2.5-0.5B-Instruct-q4f16_1-MLC');
    expect(config.appConfig.model_list[0]).toMatchObject({
      model: 'https://huggingface.co/mlc-ai/Qwen2.5-0.5B-Instruct-q4f16_1-MLC',
      model_lib: WEBLLM_LIBS['mlc-ai/Qwen2.5-0.5B-Instruct-q4f16_1-MLC']!.url
    });
    expect(config.appConfig.cacheBackend).toBe('indexeddb');
    const out = await t.run([encodeGenerateInput({ text: 'Page body.', title: 'My page' })]);
    expect(out).toEqual(['A short summary.']);
    const req = create.mock.calls[0]![0] as any;
    expect(req.messages[0].content).toContain('Title: My page');
    expect(req.messages[0].content).toContain('Page body.');
    expect(req).toMatchObject({ max_tokens: 120, temperature: 0 });
    expect(t.units([encodeGenerateInput({ text: 'abcd', title: 'x' })])).toBe(4);
    expect((t as any).stats).toMatchObject({ promptTokens: 40, outputTokens: 5 });
  });
  it('label mode returns the exact label and fails on other answers', async () => {
    const { t } = await webllmTask('classify-qwen2.5-0.5b', m => (m[0].content.includes('stars') ? 'Science.' : 'dunno'));
    expect(await t.run(['About stars.'])).toEqual(['science']);
    await expect(t.run(['Something else.'])).rejects.toThrow(/labels/);
  });
  it('json mode parses and checks the schema', async () => {
    const { t } = await webllmTask('extract-qwen2.5-0.5b', () => '```json\n{"meta_description":"d","language":"en","topics":["x"]}\n```');
    expect(await t.run(['text'])).toEqual([{ meta_description: 'd', language: 'en', topics: ['x'] }]);
  });
  it('runs the 1.5B rung of the ladder the same way', async () => {
    const big = variants(job('generate-qwen2.5-0.5b'))[1]!.job;
    const f = fakeWebLlm(() => 'Two sentences.');
    const t = generateTaskFrom(await loadWebLlmGenerator(f.mod, big), big, 'webgpu');
    expect(await t.run(['text'])).toEqual(['Two sentences.']);
    expect(f.CreateMLCEngine.mock.calls[0]![0]).toBe('Qwen2.5-1.5B-Instruct-q4f16_1-MLC');
  });
});

describe('preset generate on transformers.js (any ONNX chat model in q4)', () => {
  const onnxJob = (): JobSpec => ({ ...job('generate-qwen2.5-0.5b'), runtime: 'transformers.js@3', alternates: undefined,
    model: { ...job('generate-qwen2.5-0.5b').model, id: 'onnx-community/Qwen2.5-0.5B-Instruct', dtype: { webgpu: 'q4' } } });
  it('renders the template, decodes greedily and returns the text', async () => {
    const { tf, pipe, create } = fakeLlm(() => '  A short summary.  ');
    const t = await loadTask(tf, onnxJob(), 'webgpu');
    expect(create).toHaveBeenCalledWith('text-generation', 'onnx-community/Qwen2.5-0.5B-Instruct', expect.objectContaining({ dtype: 'q4', device: 'webgpu' }));
    const out = await t.run([encodeGenerateInput({ text: 'Page body.', title: 'My page' })]);
    expect(out).toEqual(['A short summary.']);
    const [, opts] = pipe.mock.calls[0]! as unknown as [any[], any];
    expect(opts).toEqual({ max_new_tokens: 120, do_sample: false, return_full_text: false });
  });
  it('reads plain string answers too', () => {
    expect(answerOf([{ generated_text: 'hi' }])).toBe('hi');
    expect(() => answerOf([{}])).toThrow();
  });
});
