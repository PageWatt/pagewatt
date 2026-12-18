// Messages between the bench page and its worker.

import type { Backend, JobSpec, WorkUnit } from '@pagewatt/spec';

export interface BenchRequest {
  type: 'bench';
  job: JobSpec;
  backend: Backend;
  batch: number;
  /** Usage cap, percent of time busy (rests between batches). */
  cap: number;
  seconds: number;
  /** 16 kHz mono clip for audio tasks (decoded on the page: workers have no AudioContext). */
  audio?: Float32Array;
}

export interface QualityRequest {
  type: 'quality';
  job: JobSpec;
  backend: Backend;
  audio?: Float32Array;
}

export type ToWorker = BenchRequest | QualityRequest | { type: 'stop' };

export interface RunResult {
  when: string;
  job: string;
  task: string;
  preset?: string;
  model: string;
  backend: Backend;
  cap: number;
  batch: number;
  loadSeconds: number;
  seconds: number;
  inputsPerSecond: number;
  unitsPerSecond: number;
  unit: WorkUnit['unit'];
  p50ms: number;
  stopped: boolean;
  /** Preset "generate": prompt tokens read and tokens written per busy second, and busy seconds per page. */
  promptTokensPerSecond?: number;
  outputTokensPerSecond?: number;
  secondsPerPage?: number;
}

export interface QualityRow {
  /** What went in: the text, or a description of the image or clip. */
  input: string;
  /** Image URL to show next to the result, for image tasks. */
  image?: string;
  /** Text output, or JSON for structured outputs. */
  output: string;
  reference?: string;
  wer?: number;
  /** Character error rate (OCR), on letters and digits only. */
  cer?: number;
}

export type FromWorker =
  | { type: 'phase'; text: string; pct: number }
  | { type: 'tick'; unitsPerSecond: number; inputsPerSecond: number; elapsed: number; seconds: number }
  | { type: 'done'; result: RunResult }
  | { type: 'quality'; job: string; backend: Backend; rows: QualityRow[]; seconds: number }
  | { type: 'error'; message: string }
  /** The worker is unusable (runtime aborted or hung): the page must replace it. */
  | { type: 'fatal'; message: string };
