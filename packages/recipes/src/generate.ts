// Preset "generate" (prompt over pages): a small instruct LLM applied to each page or passage.
//
// Two layers, so later features can reuse the model loading without the job machinery:
//   loadGenerator  — loads a hash-pinned chat model with the approved runtime and generates greedily
//                    from chat messages. Knows nothing about jobs. A future "ask this site" widget
//                    (the reader's own question, answered in their own browser from the site's search
//                    index) would call this directly.
//   loadGenerateTask — the job preset: renders the template for each input, generates, and turns the
//                    answer into the job's result (text, an exact label, or a schema-checked object).
// This module is only imported by the sandboxed worker, never by the page runner.

import {
  DEFAULT_MAX_OUTPUT, decodeGenerateInput, generateMessages, generateParams, parseGenerated, taskInfo, workUnit,
  type Backend, type DType, type JobSpec, type ModelRef
} from '@pagewatt/spec';
import type { LoadedTask, LoadProgress, TaskInput, TransformersModule } from './index.ts';

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }

export interface Generation {
  text: string;
  /** Tokens in the prompt (after the chat template) and generated. */
  promptTokens: number;
  outputTokens: number;
}

export interface Generator {
  model: ModelRef;
  backend: Backend;
  /** Greedy decoding (temperature 0): same input, same backend, same output. */
  generate(messages: ChatMessage[], maxNewTokens: number): Promise<Generation>;
  dispose(): Promise<void>;
}

type Pipe = ((...args: unknown[]) => Promise<any>) & {
  tokenizer?: ((text: string, o?: Record<string, unknown>) => { input_ids: { dims: number[] } }) & {
    apply_chat_template?: (m: ChatMessage[], o: Record<string, unknown>) => string;
  };
  dispose?: () => Promise<void>;
};

const count = (pipe: Pipe, text: string): number => {
  try { return pipe.tokenizer ? pipe.tokenizer(text, { add_special_tokens: false }).input_ids.dims.at(-1) ?? 0 : 0; } catch { return 0; }
};

/** The assistant's answer from a text-generation result (chat output or plain string). */
export function answerOf(raw: unknown): string {
  const first = Array.isArray(raw) ? raw[0] : raw;
  const g = first && typeof first === 'object' ? (first as { generated_text?: unknown }).generated_text : first;
  if (typeof g === 'string') return g;
  if (Array.isArray(g)) {
    const last = g[g.length - 1] as ChatMessage | undefined;
    if (last && last.role === 'assistant' && typeof last.content === 'string') return last.content;
  }
  throw new Error('The model returned no answer.');
}

export async function loadGenerator(
  tf: TransformersModule,
  model: ModelRef,
  backend: Backend,
  dtype: DType,
  onProgress?: (p: LoadProgress) => void
): Promise<Generator> {
  const files: Record<string, [number, number]> = {};
  const pipe = (await tf.pipeline('text-generation', model.id, {
    device: backend,
    dtype,
    revision: model.revision,
    progress_callback: (p: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (p.status !== 'progress' || !p.file || !p.total) return;
      files[p.file] = [p.loaded ?? 0, p.total];
      let loadedBytes = 0, totalBytes = 0;
      for (const [l, t] of Object.values(files)) { loadedBytes += l; totalBytes += t; }
      onProgress?.({ loadedBytes, totalBytes });
    }
  })) as unknown as Pipe;

  return {
    model, backend,
    dispose: async () => { await pipe.dispose?.(); },
    async generate(messages, maxNewTokens) {
      const raw = await pipe(messages, { max_new_tokens: maxNewTokens, do_sample: false, return_full_text: false });
      const text = answerOf(raw);
      let prompt = '';
      try { prompt = pipe.tokenizer?.apply_chat_template?.(messages, { tokenize: false, add_generation_prompt: true }) ?? ''; }
      catch { prompt = messages.map(m => m.content).join('\n'); }
      return { text, promptTokens: count(pipe, prompt), outputTokens: count(pipe, text) };
    }
  };
}

/** Counters for the bench: tokens read and written since load. */
export interface GenerateStats { promptTokens: number; outputTokens: number; generateSeconds: number }

export async function loadGenerateTask(
  tf: TransformersModule,
  job: JobSpec,
  backend: Backend,
  onProgress?: (p: LoadProgress) => void
): Promise<LoadedTask & { stats: GenerateStats; raw: string[] }> {
  const dtype = job.model.dtype[backend];
  if (dtype === undefined) throw new Error(`Job "${job.name}" has no dtype for ${backend}.`);
  const params = generateParams(job.params);
  const gen = await loadGenerator(tf, job.model, backend, dtype, onProgress);
  const maxBytes = job.output.max_bytes ?? DEFAULT_MAX_OUTPUT;
  const stats: GenerateStats = { promptTokens: 0, outputTokens: 0, generateSeconds: 0 };
  /** The model's raw answers of the last run (the bench shows them next to the parsed results). */
  const raw: string[] = [];

  return {
    job, backend, task: taskInfo(job), unit: workUnit(job), stats, raw,
    dispose: () => gen.dispose(),
    units: (inputs: TaskInput[]) => inputs.reduce<number>((s, x) => s + (typeof x === 'string' ? decodeGenerateInput(x).text.length : 0), 0),
    async run(inputs: TaskInput[]) {
      raw.length = 0;
      const out: unknown[] = [];
      for (const x of inputs) {
        if (typeof x !== 'string') throw new Error('Preset "generate" takes text inputs.');
        const t0 = performance.now();
        const g = await gen.generate(generateMessages(params, decodeGenerateInput(x)), params.maxNewTokens);
        stats.generateSeconds += (performance.now() - t0) / 1000;
        stats.promptTokens += g.promptTokens; stats.outputTokens += g.outputTokens;
        raw.push(g.text);
        const v = parseGenerated(params, g.text);
        const size = new TextEncoder().encode(JSON.stringify(v)).length;
        if (size > maxBytes) throw new Error(`Output is ${size} bytes, over the job's limit of ${maxBytes}.`);
        out.push(v);
      }
      return out;
    }
  };
}
