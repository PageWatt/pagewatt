// Recipes: turn a validated job spec into "load the model, count work, run a batch".
// The runtime module (transformers.js) is passed in: the caller loads it from the approved,
// pinned URL in RUNTIMES, so recipes never fetch code themselves.

import { RECIPES, dtypeFor, type Backend, type JobSpec } from '@pagewatt/spec';

export { wordErrorRate, normalizeWords } from './quality.ts';

/** Audio inputs are mono Float32 PCM at this rate (what speech models expect). */
export const AUDIO_RATE = 16000;

export type TaskInput = string | Float32Array;
export type TaskOutput = number[] | string;

/** The subset of the transformers.js module we use. */
export interface TransformersModule {
  env: { allowLocalModels: boolean; useBrowserCache: boolean };
  pipeline: (task: string, model: string, options: Record<string, unknown>) => Promise<Pipe>;
}
type Pipe = ((input: unknown, options?: Record<string, unknown>) => Promise<any>) & {
  tokenizer?: (texts: string[], options: Record<string, unknown>) => { attention_mask: { data: ArrayLike<number | bigint> } };
  dispose?: () => Promise<void>;
};

export interface LoadProgress { loadedBytes: number; totalBytes: number }

export interface LoadedRecipe {
  job: JobSpec;
  backend: Backend;
  /** Work units in a batch, in the recipe's unit (tokens, characters, audio seconds). */
  units(inputs: TaskInput[]): number;
  run(inputs: TaskInput[]): Promise<TaskOutput[]>;
  dispose(): Promise<void>;
}

export async function loadRecipe(
  tf: TransformersModule,
  job: JobSpec,
  backend: Backend,
  onProgress?: (p: LoadProgress) => void
): Promise<LoadedRecipe> {
  const dtype = dtypeFor(job, backend);
  if (dtype === null) throw new Error(`Job "${job.name}" has no dtype for ${backend}.`);
  const info = RECIPES[job.recipe];
  const files: Record<string, [number, number]> = {};
  const pipe = await tf.pipeline(info.pipeline, job.model.id, {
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
  });
  const params = job.params ?? {};
  const dispose = async () => { await pipe.dispose?.(); };
  const texts = (inputs: TaskInput[]) => inputs.map(x => {
    if (typeof x !== 'string') throw new Error(`${job.recipe} takes text inputs.`);
    return x;
  });

  switch (job.recipe) {
    case 'embed':
      return {
        job, backend, dispose,
        units(inputs) {
          if (!pipe.tokenizer) throw new Error('Embedding model has no tokenizer.');
          const enc = pipe.tokenizer(texts(inputs), { padding: true, truncation: true });
          let n = 0; for (const v of Array.from(enc.attention_mask.data)) n += Number(v);
          return n;
        },
        async run(inputs) {
          const out = await pipe(texts(inputs), { pooling: params.pooling ?? 'mean', normalize: params.normalize ?? true });
          const rows: number[][] = out.tolist();
          out.dispose?.();
          return rows;
        }
      };
    case 'translate':
      return {
        job, backend, dispose,
        units: inputs => texts(inputs).reduce((s, t) => s + t.length, 0),
        async run(inputs) {
          const out: Array<{ translation_text: string }> = await pipe(texts(inputs), { ...params });
          if (!Array.isArray(out) || out.length !== inputs.length) throw new Error('Translation returned the wrong number of results.');
          return out.map(o => o.translation_text);
        }
      };
    case 'transcribe':
      return {
        job, backend, dispose,
        units: inputs => inputs.reduce((s, a) => s + (typeof a === 'string' ? 0 : a.length / AUDIO_RATE), 0),
        async run(inputs) {
          const audio = inputs.map(a => {
            if (!(a instanceof Float32Array)) throw new Error('transcribe takes 16 kHz audio inputs.');
            return a;
          });
          const raw = await pipe(audio.length === 1 ? audio[0] : audio, { ...params });
          const out: Array<{ text: string }> = Array.isArray(raw) ? raw : [raw];
          if (out.length !== inputs.length) throw new Error('Transcription returned the wrong number of results.');
          return out.map(o => o.text.trim());
        }
      };
  }
}
