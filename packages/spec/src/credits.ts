// Exchange credits (SPEC.md §3.2, §3.3). 1 credit = 1 second of busy work on the reference device:
// the M1 bench laptop (Intel Iris Xe class GPU, Chrome, WebGPU). A task's price is its work in input
// units divided by the reference speed of its model, so all tasks share one currency.
// Credits are non-transferable between people and never cash (CLAUDE.md principle 4).

import { fheTaskCredits, type ParamName } from '@pagewatt/fhe/job';
import { audioSeconds } from './audio.ts';
import type { JobSpec } from './index.ts';
import { taskInfo } from './index.ts';
import { TRIAL_FACTOR, factorUnits, isFactorJob } from './math.ts';
import { GENERATE_DEFAULT_TOKENS, decodeGenerateInput, type GenerateMode } from './generate.ts';

/** Amounts are stored in thousandths of a credit, so the ledger adds up exactly. */
export const MILLI = 1000;

export interface ReferenceSpeed {
  model: string;
  /** Input units per busy second on the reference device (GPU at 100%, rests excluded). */
  perSecond: number;
  unit: 'character' | 'audio-second' | 'image' | 'candidate';
  source: string;
  /** Estimated from early completed tasks (SPEC §5.1), not yet confirmed by a bench run or the admin. */
  estimated?: boolean;
}

/**
 * Busy speeds from bench/RESULTS.md, keyed by model.sha256. Capped measurements are scaled to 100%
 * (busy = capped / 0.3). Models without an entry can run on own traffic but cannot buy outside capacity.
 * A model that serves several presets with different prompts (Florence-2: caption, detailed caption, OCR)
 * is keyed "<sha256>|<prompt>", since a page of OCR takes far longer than a one-line caption.
 */
export const REFERENCE_SPEEDS: Record<string, ReferenceSpeed> = {
  // Trial factoring (math.ts), Iris Xe at 100%: 2^27 candidates in 2.68 s (bench/RESULTS.md, 23 Dec 2026).
  [TRIAL_FACTOR.files.sha256[TRIAL_FACTOR.files.module]!]: { model: 'pagewatt/trial-factor', perSecond: 50_000_000, unit: 'candidate', source: 'Iris Xe GPU 100%: 50M candidates/s' },
  // 9,692 tokens/s at 100% GPU × 5.20 characters per token on the bench corpus.
  b7265138b11ea94973b05d5ac5b655a6414c98e9ad84ad26c34a2c3296a03313: { model: 'Xenova/all-MiniLM-L6-v2', perSecond: 50_400, unit: 'character', source: 'M1 GPU 100%' },
  ec70ce0115f0b947bcd91ef30320cc753cbb848c6209c7748ef23952af068754: { model: 'Xenova/opus-mt-en-fr', perSecond: 1_067, unit: 'character', source: 'M1 GPU 30%: 320 chars/s' },
  '8981c19bc4ab965c77d683835b1cbc267bf923d4bfdd32ca0ef4c627dedce9b4': { model: 'distilbert sst-2', perSecond: 15_830, unit: 'character', source: 'M1 GPU 30%: 4,749 chars/s' },
  f7e3b24b3baf7a5645cdcd3ed1391a91157de1715934469e37a58c91cc3c64a3: { model: 'Xenova/whisper-tiny.en', perSecond: 24.3, unit: 'audio-second', source: 'M1 GPU 30%: 7.3 audio s/s' },
  a3c8b53ba4330d6df9af482cc537d9f75f967ccf917286243c5c09f4e141ce27: { model: 'onnx-community/moonshine-tiny-ONNX', perSecond: 23, unit: 'audio-second', source: 'M1 GPU 30%: 6.9 audio s/s' },
  f0ffd08b27bf093235b8b61dbebbeaf873eb063e8abfe577d8e1464e322e4024: { model: 'Xenova/whisper-base', perSecond: 10.7, unit: 'audio-second', source: 'M1 GPU 30%: 3.2 audio s/s' },
  '4616c9c6c2966a2cbff3a5c275aeb03f5d9320de1af36302710a5fd89129a8c6': { model: 'Xenova/mobilevit-small', perSecond: 11.3, unit: 'image', source: 'M1 GPU 30%: 3.4 images/s' },
  f418d2ec17e681706ee7830133d2dbe6b43b3d5990757b47eaec74635a0c7d61: { model: 'Xenova/yolos-tiny', perSecond: 0.28, unit: 'image', source: 'M1 GPU 30%: 0.085 images/s' },
  bf55bacaab72d8178032194cca088467e26634b56841419d789f606157b3f689: { model: 'Xenova/vit-gpt2-image-captioning', perSecond: 0.72, unit: 'image', source: 'M1 GPU 30%: 0.215 images/s' },
  // Preset "generate" (prompt over pages) on WebLLM, measured 18 Dec 2026 on the reference laptop (bench/RESULTS.md).
  // A task is priced on input characters + max_new_tokens × GENERATED_TOKEN_CHARS, so perSecond is set from the
  // measured decode speed: GENERATED_TOKEN_CHARS characters per generated-token time.
  // 0.5B: 13.7 tokens/s → 130 / 0.073 s ≈ 1,780. 1.5B: 6.9 tokens/s → 130 / 0.145 s ≈ 900.
  '9c0b15829d40e2b27bb614fcfd912eacf9b72ec2f7bc59c99709ed5dd3e29ccf': { model: 'mlc-ai/Qwen2.5-0.5B-Instruct-q4f16_1-MLC', perSecond: 1_780, unit: 'character', source: 'Iris Xe laptop, WebLLM, 13.7 tokens/s decode (18 Dec 2026)' },
  '01f0e7db0d7ce06095156d763d9794e5da8bd66c662069ff366aeb5a2cb0548a': { model: 'mlc-ai/Qwen2.5-1.5B-Instruct-q4f16_1-MLC', perSecond: 900, unit: 'character', source: 'Iris Xe laptop, WebLLM, 6.9 tokens/s decode (18 Dec 2026)' }
};

/**
 * Preset "generate": one generated token takes about as long as reading this many input characters
 * (decoding is one token at a time; reading the prompt is parallel). Tasks are priced on
 * input characters + max_new_tokens × this, an upper bound known before the task runs. Kept at 130 after the
 * WebLLM measurements (18 Dec 2026): a 450-character page classified (about 600 characters with the template,
 * max 8 tokens) is priced 0.9 s on the 0.5B model and 1.8 s on the 1.5B; measured 0.6 s and 1.8 s.
 */
export const GENERATED_TOKEN_CHARS = 130;

/** Credits a site gets when its domain is verified, so it can try the exchange before earning. */
export const WELCOME_CREDITS = 3600;

/**
 * Platform share (SPEC §3.4): 1 task in 100 goes to PageWatt's own public-data jobs, which keep the
 * servers running. Disclosed in the consent banner; if the platform has no work, the task stays with the site.
 */
export const PLATFORM_SHARE = 0.01;
export const PLATFORM_SITE = 'platform';

// ---- Estimated speeds (any Hugging Face model, SPEC §5.1) ----

/** Tasks a model must complete before its estimated speed may price market work. */
export const ESTIMATE_MIN_TASKS = 20;

/** Speeds estimated from completed tasks, keyed by model.sha256 (loaded by the platform from its database). */
const ESTIMATED: Map<string, ReferenceSpeed> = new Map();

export interface SpeedSample {
  /** Work units done (taskUnits) and busy seconds spent, summed over accepted tasks. */
  units: number;
  seconds: number;
  tasks: number;
}

/**
 * A reference speed from samples: total units ÷ total reference-device seconds. Each sample's seconds are
 * normalized first by its device's ratio (device speed ÷ reference device speed, 1 when unknown), so fast
 * and slow devices land on the same scale. Null until ESTIMATE_MIN_TASKS tasks are in.
 */
export function estimateSpeed(model: string, unit: ReferenceSpeed['unit'], samples: Array<SpeedSample & { ratio?: number }>): ReferenceSpeed | null {
  let units = 0, seconds = 0, tasks = 0;
  for (const s of samples) {
    const r = s.ratio && Number.isFinite(s.ratio) && s.ratio > 0 ? s.ratio : 1;
    if (!(s.units > 0) || !(s.seconds > 0)) continue;
    units += s.units; seconds += s.seconds * r; tasks += s.tasks;
  }
  if (tasks < ESTIMATE_MIN_TASKS || seconds <= 0) return null;
  return { model, perSecond: units / seconds, unit, source: `estimated from ${tasks} tasks`, estimated: true };
}

/** Replaces the estimated speeds (the platform calls this with its table). Measured speeds always win. */
export function setEstimatedSpeeds(list: Record<string, ReferenceSpeed>) {
  ESTIMATED.clear();
  for (const [k, v] of Object.entries(list)) if (!REFERENCE_SPEEDS[k]) ESTIMATED.set(k, v);
}

/** The reference speed of a job's model (and prompt, when the speed depends on it). */
export function referenceSpeed(job: Pick<JobSpec, 'model' | 'params'>): ReferenceSpeed | undefined {
  const prompt = job.params?.prompt;
  return (typeof prompt === 'string' ? REFERENCE_SPEEDS[`${job.model.sha256}|${prompt}`] : undefined) ?? REFERENCE_SPEEDS[job.model.sha256]
    ?? ESTIMATED.get(job.model.sha256);
}

/** True when the job's model has a measured (bench) speed, not just an estimate or nothing. */
export const hasMeasuredSpeed = (job: Pick<JobSpec, 'model' | 'params'>) => { const r = referenceSpeed(job); return !!r && !r.estimated; };

/** Unit of the reference speed for a job (what taskUnits counts). */
export function speedUnit(job: JobSpec): ReferenceSpeed['unit'] {
  if (isFactorJob(job)) return 'candidate';
  const kind = taskInfo(job).input;
  return kind === 'text' ? 'character' : kind === 'audio' ? 'audio-second' : 'image';
}

/** Work in one task, in the unit of its reference speed (generate: input characters + the token allowance). */
export function taskUnits(job: JobSpec, input: string): number {
  if (isFactorJob(job)) return factorUnits(input);
  const kind = taskInfo(job).input;
  if (job.preset === 'generate' || (job.runtime !== 'transformers.js@3' && job.task === 'text-generation')) {
    const max = Number(job.params?.max_new_tokens ?? GENERATE_DEFAULT_TOKENS[(job.params?.output as GenerateMode) ?? 'text'] ?? 160);
    const text = job.preset === 'generate' ? decodeGenerateInput(input).text : input;
    return text.length + max * GENERATED_TOKEN_CHARS;
  }
  return kind === 'text' ? input.length : kind === 'audio' ? (audioSeconds(input) ?? (job.chunking?.unit === 'seconds' ? job.chunking.max : 30)) : 1;
}

export const hasReferenceSpeed = (job: JobSpec) => referenceSpeed(job) !== undefined;

/** Price of one task in millicredits (at least 1), or null when the model has no reference speed. */
export function taskPrice(job: JobSpec, input: string): number | null {
  // Encrypted jobs: one task is one ciphertext, priced by measured time × a bandwidth factor (SPEC §6.6).
  const fhe = (job as unknown as { fhe?: { params: ParamName } }).fhe;
  if (job.runtime === 'fhe' && fhe) return Math.round(fheTaskCredits(fhe.params, 1) * MILLI);
  const ref = referenceSpeed(job);
  if (!ref) return null;
  return Math.max(1, Math.round((taskUnits(job, input) / ref.perSecond) * MILLI));
}

export const formatCredits = (milli: number) =>
  (milli / MILLI).toLocaleString('en-US', { minimumFractionDigits: milli % MILLI ? 2 : 0, maximumFractionDigits: 3 });

/** What a site does with its visitors' capacity when its own queue is empty. */
export type IdleChoice = 'bank' | 'off' | 'math';
