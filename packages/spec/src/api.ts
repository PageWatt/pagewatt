// Wire format between the runner (browser) and the platform. SPEC.md §4.3–4.4.

import type { Backend, DeviceProfile, JobSpec } from './index.ts';

/** A task input: text, or a public URL for an image or audio input. */
export type WireInput = string;

export interface LeaseRequest {
  /** Public site id from the snippet (data-site). */
  site: string;
  /** Random key kept in the contributor's browser. Never personal data. */
  contributor: string;
  device: DeviceProfile & {
    /** Backends this browser can use, best first. */
    backends: Backend[];
    /** Usage cap in percent (rests between tasks). */
    cap: number;
    /** A phone or tablet (SPEC §11): smaller leases, and no jobs limited to computers. */
    mobile?: boolean;
  };
  /** Measured busy speed (tasks per second of work) per model sha256 and backend, e.g. { "<sha>|webgpu": 11.3 }. */
  rates?: Record<string, number>;
  /**
   * Work beyond this site's own jobs that the visitor's consent covers: other sites' jobs (exchange),
   * buyers' jobs (market) and the platform share. Absent: this site's own jobs only.
   */
  accept?: Array<'exchange' | 'platform' | 'market' | 'math'>;
}

/** Whose work a lease is: the site's own, another site's (paid in credits), the platform share, or a buyer's. */
export type LeaseMode = 'own' | 'exchange' | 'platform' | 'market' | 'math';

export interface LeasedTask { id: string; input: WireInput }

export type LeaseResponse =
  | { lease: string; expires: number; job: JobSpec; backend: Backend; tasks: LeasedTask[]; site?: string; mode?: LeaseMode }
  | { lease: null; retryAfter: number; reason: string };

export interface SubmitRequest {
  /** Same site id as the lease request. */
  site: string;
  lease: string;
  contributor: string;
  /** Seconds the device spent working on this lease, rests excluded. */
  busySeconds: number;
  /** First submission of this page view (counts pages read without ads on the impact page). */
  visit?: boolean;
  results: Array<{ id: string; output: unknown } | { id: string; error: string }>;
}

export interface SubmitResponse { accepted: number; rejected: number }

export interface CreateJobRequest {
  spec: JobSpec;
  /** Task inputs, each already chunked (≤ the job's chunking.max). `ref` is the job owner's own id. */
  /** For audio: a long file is cut into windows of chunking.max seconds (MP3s are measured; other formats need `seconds`). */
  inputs: Array<{ ref: string; input: WireInput; title?: string; url?: string; seconds?: number }>;
  /**
   * Known-answer tasks: inputs with outputs computed by a trusted reference run, per backend
   * (different builds legitimately differ). Mixed unseen into leases (verification.known_answer_rate).
   */
  knownAnswers?: Array<{ input: WireInput; expected: Partial<Record<Backend, unknown>> }>;
}

export interface JobStatus {
  id: string;
  name: string;
  /** preparing: the platform is still reading the site's pages. failed: nothing to do (see error). */
  state: 'preparing' | 'active' | 'paused' | 'done' | 'cancelled' | 'failed';
  created?: number;
  /** For jobs built from a sitemap. */
  pages?: { found: number; read: number; skipped: number };
  error?: string;
  /** Tasks given up after repeated failures (bad input, or a model that can't handle it). */
  failed?: number;
  /** Credits set aside for outside capacity and spent so far, in millicredits. */
  exchange?: { budget: number; spent: number };
  tasks: number;
  done: number;
  verified: number;
  leased: number;
  queued: number;
  /** Perpetual (watched) sitemap jobs: check interval and last check (ms). */
  watch?: { everyHours: number; lastCheck: number };
  /** When a finished job's results are erased (ms), or null while they are kept because they are in use. */
  erases?: number | null;
}

export const leaseRateKey = (sha256: string, backend: Backend) => `${sha256}|${backend}`;
