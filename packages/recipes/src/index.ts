// Generic task executor: runs any task the job's approved runtime supports.
// The runtime module (transformers.js) is passed in: the caller loads it from the approved,
// pinned URL in RUNTIMES, so this package never fetches code itself.
// Presets (embed, transcribe…) are just job specs with a known work unit: no special code here.

import {
  DEFAULT_MAX_OUTPUT, dtypeFor, taskInfo, workUnit,
  type Backend, type JobSpec, type TaskInfo, type WorkUnit
} from '@pagewatt/spec';
import { toJson, textOf } from './normalize.ts';
import { loadGenerateTask } from './generate.ts';
import { imageEmbeds, loadImageTextToText, readImage, type ImageRuntime, type ModelLike, type ProcessorLike, type RawImageLike } from './image.ts';

export { wordErrorRate, normalizeWords } from '@pagewatt/spec';
export { toJson, textOf, encodeWav } from './normalize.ts';
export { loadGenerator, loadGenerateTask, generateTaskFrom, chatTaskFrom, answerOf, type ChatMessage, type Generator, type Generation, type GenerateStats } from './generate.ts';
export { readImage, l2normalize, type ImageRuntime } from './image.ts';
export { loadWllamaGenerator, loadWebLlmGenerator, type WllamaModule, type WebLlmModule } from './llm.ts';

/** Audio inputs are mono Float32 PCM at this rate (what speech models expect). */
export const AUDIO_RATE = 16000;
/** An empty transcript for more audio than this is retried as two halves. */
export const EMPTY_RETRY_SECONDS = 10;

/** Text, an image URL (https: or data:), or 16 kHz mono audio. */
export type TaskInput = string | Float32Array;

/** The subset of the transformers.js module we use. */
export interface TransformersModule extends ImageRuntime {
  env: { allowLocalModels: boolean; useBrowserCache: boolean };
  pipeline: (task: string, model: string, options: Record<string, unknown>) => Promise<Pipe>;
}
type Pipe = ((...args: unknown[]) => Promise<any>) & {
  processor?: ProcessorLike;
  model?: ModelLike;
  tokenizer?: (texts: string[], options: Record<string, unknown>) => { attention_mask: { data: ArrayLike<number | bigint> } };
  dispose?: () => Promise<void>;
};

export interface LoadProgress { loadedBytes: number; totalBytes: number }

export interface LoadedTask {
  job: JobSpec;
  backend: Backend;
  task: TaskInfo;
  unit: WorkUnit;
  /** Work in a batch, in the job's work unit (tokens, characters, audio seconds, images). */
  units(inputs: TaskInput[]): number;
  /** One JSON-safe output per input, each within output.max_bytes. */
  run(inputs: TaskInput[]): Promise<unknown[]>;
  dispose(): Promise<void>;
}

export async function loadTask(
  tf: TransformersModule,
  job: JobSpec,
  backend: Backend,
  onProgress?: (p: LoadProgress) => void
): Promise<LoadedTask> {
  // Prompt over pages: its own path (chat template, greedy decoding, strict output modes).
  if (job.preset === 'generate') return loadGenerateTask(tf, job, backend, onProgress);
  const task = taskInfo(job);
  const unit = workUnit(job);
  const dtype = dtypeFor(job, backend);
  if (dtype === null) throw new Error(`Job "${job.name}" has no dtype for ${backend}.`);

  const files: Record<string, [number, number]> = {};
  const loadOptions = {
    device: backend,
    dtype,
    revision: job.model.revision,
    progress_callback: (p: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (p.status !== 'progress' || !p.file || !p.total) return;
      files[p.file] = [p.loaded ?? 0, p.total];
      let loadedBytes = 0, totalBytes = 0;
      for (const [l, t] of Object.values(files)) { loadedBytes += l; totalBytes += t; }
      onProgress?.({ loadedBytes, totalBytes });
    }
  };
  // Florence-2 style models have no pipeline: they run by model class with a fixed task prompt.
  const i2t = job.task === 'image-text-to-text' ? await loadImageTextToText(tf, job, loadOptions) : null;
  const pipe: Pipe = i2t ? Object.assign(async () => { throw new Error('unused'); }, { dispose: i2t.dispose }) : await tf.pipeline(job.task, job.model.id, loadOptions);
  // CLIP / SigLIP: the projected image embedding, not the pipeline's hidden states.
  const projected = job.params?.embeds === 'image_embeds';

  // Positional arguments come from the task's call shape; every other param is an option.
  const params = Object.fromEntries(Object.entries(job.params ?? {}).filter(([k]) => k !== 'embeds'));
  const call = task.call ?? ['$input'];
  const options: Record<string, unknown> = Object.fromEntries(Object.entries(params).filter(([k]) => !call.includes(k)));
  const args = (input: unknown) => [...call.map(a => (a === '$input' ? input : params[a])), options];
  const maxBytes = job.output.max_bytes ?? DEFAULT_MAX_OUTPUT;

  function checkInputs(inputs: TaskInput[]) {
    for (const x of inputs) {
      const ok = task.input === 'audio' ? x instanceof Float32Array : typeof x === 'string';
      if (!ok) throw new Error(`Task "${job.task}" takes ${task.input} inputs.`);
    }
  }

  async function finish(raw: unknown): Promise<unknown> {
    return checkSize(task.output === 'text' ? textOf(raw) : await toJson(raw));
  }

  return {
    job, backend, task, unit,
    dispose: async () => { await pipe.dispose?.(); },

    units(inputs) {
      checkInputs(inputs);
      switch (unit.unit) {
        case 'token': {
          if (!pipe.tokenizer) throw new Error('This model has no tokenizer to count tokens.');
          const enc = pipe.tokenizer(inputs as string[], { padding: true, truncation: true });
          let n = 0; for (const v of Array.from(enc.attention_mask.data)) n += Number(v);
          return n;
        }
        case 'character': return (inputs as string[]).reduce((s, t) => s + t.length, 0);
        case 'audio second': return (inputs as Float32Array[]).reduce((s, a) => s + a.length / AUDIO_RATE, 0);
        case 'image': return inputs.length;
      }
    },

    async run(rawInputs) {
      checkInputs(rawInputs);
      if (rawInputs.length === 0) return [];
      // Images are read here (once, credentials omitted) so unreadable ones fail as "skipped: …".
      const images: RawImageLike[] | null = task.input === 'image' && (tf.RawImage || i2t || projected)
        ? await Promise.all((rawInputs as string[]).map(u => readImage(u, tf))) : null;
      if (i2t) { const out: unknown[] = []; for (const im of images ?? []) out.push(checkSize(await i2t.run(im))); return out; }
      if (projected) {
        if (!pipe.processor || !pipe.model || !images) throw new Error('This model cannot give image_embeds.');
        const out: unknown[] = []; for (const im of images) out.push(checkSize(await imageEmbeds(pipe.processor, pipe.model, im))); return out;
      }
      const inputs: unknown[] = images ?? rawInputs;
      let outs: unknown[];
      if (task.batch && inputs.length > 1) {
        const raw = await pipe(...args(inputs));
        // Embedding pipelines return one tensor for the whole batch: split it into rows.
        const rows = task.output === 'embedding' ? await toJson(raw) : raw;
        if (!Array.isArray(rows) || rows.length !== inputs.length) throw new Error('The model returned the wrong number of results.');
        outs = await Promise.all(rows.map(r => (task.output === 'embedding' ? checkSize(r) : finish(r))));
      } else {
        outs = [];
        for (const x of inputs) {
          const raw = await pipe(...args(x));
          outs.push(task.output === 'embedding' ? checkSize(((await toJson(raw)) as unknown[])[0]) : await finish(raw));
        }
      }
      // Small speech models now and then return nothing for a stretch of speech (Moonshine does,
      // on some windows). Rather than lose it, transcribe the two halves, again if needed.
      // Deterministic, so duplicate checks between browsers still agree.
      for (let i = 0; i < inputs.length; i++) {
        const x = inputs[i];
        if (x instanceof Float32Array && outs[i] === '' && x.length > EMPTY_RETRY_SECONDS * AUDIO_RATE) outs[i] = await halves(x);
      }
      return outs;
    }
  };

  async function halves(x: Float32Array): Promise<string> {
    const mid = Math.floor(x.length / 2), parts: string[] = [];
    for (const half of [x.subarray(0, mid), x.subarray(mid)]) {
      let t = (await finish(await pipe(...args(half)))) as string;
      if (t === '' && half.length > EMPTY_RETRY_SECONDS * AUDIO_RATE) t = await halves(half);
      if (t) parts.push(t);
    }
    return parts.join(' ');
  }

  function checkSize(out: unknown) {
    const size = new TextEncoder().encode(JSON.stringify(out)).length;
    if (size > maxBytes) throw new Error(`Output is ${size} bytes, over the job's limit of ${maxBytes}.`);
    return out;
  }
}
