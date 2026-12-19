// Messages between the page and the sandboxed worker.
import type { Backend, JobSpec } from '@pagewatt/spec';

/** Text, a public image URL, or decoded 16 kHz mono audio. */
/**
 * Internal mirrors for self-hosted, air-gapped setups (SPEC §6.5): the same files from another base URL.
 * Every file is still checked against its sha256, so a mirror can't change what runs.
 */
export interface Mirror { models?: string; runtime?: string }

export type SandboxInput = string | Float32Array;

export type ToSandbox =
  | { type: 'files' }
  | { type: 'load'; id: number; job: JobSpec; backend: Backend; mirror?: Mirror; fheKey?: string }
  | { type: 'run'; id: number; inputs: SandboxInput[] };

export type RunOutcome = { output: unknown } | { error: string };

export type FromSandbox =
  | { type: 'progress'; loadedBytes: number; totalBytes: number }
  | { type: 'loaded'; id: number; seconds: number }
  | { type: 'ran'; id: number; outcomes: RunOutcome[]; busySeconds: number }
  | { type: 'failed'; id: number; message: string }
  | { type: 'fatal'; message: string };
