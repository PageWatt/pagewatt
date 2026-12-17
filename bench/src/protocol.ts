// Messages between the bench page and its worker.

import type { Backend, JobSpec } from '@pagewatt/spec';

export interface BenchRequest {
  type: 'bench';
  job: JobSpec;
  backend: Backend;
  batch: number;
  /** Usage cap, percent of time busy (rests between batches). */
  cap: number;
  seconds: number;
  /** 16 kHz mono clip for transcribe jobs (decoded on the page: workers have no AudioContext). */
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
  recipe: JobSpec['recipe'];
  model: string;
  backend: Backend;
  cap: number;
  batch: number;
  loadSeconds: number;
  seconds: number;
  inputsPerSecond: number;
  unitsPerSecond: number;
  p50ms: number;
  stopped: boolean;
}

export interface QualityRow { input: string; output: string; reference?: string; wer?: number }

export type FromWorker =
  | { type: 'phase'; text: string; pct: number }
  | { type: 'tick'; unitsPerSecond: number; inputsPerSecond: number; elapsed: number; seconds: number }
  | { type: 'done'; result: RunResult }
  | { type: 'quality'; job: string; backend: Backend; rows: QualityRow[]; seconds: number }
  | { type: 'error'; message: string }
  /** The worker is unusable (runtime aborted or hung): the page must replace it. */
  | { type: 'fatal'; message: string };
