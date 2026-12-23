// Math research (decided 23 Dec 2026): a site's idle capacity can be donated to the Great Internet Mersenne
// Prime Search (GIMPS), a volunteer project whose server accepts trial-factoring results from participants.
// The program is PageWatt's own trial-factoring runtime (packages/factor), reviewed and pinned here by the
// sha256 of its built file, so it runs like any approved runtime: no model files, nothing else fetched.
//
// Math jobs live on one platform-run queue (MATH_SITE) and run only in mode "math": for visitors of sites
// whose owner chose "Donate to math research", who were told so in the banner. Every task is computed twice
// and the two results must match byte for byte (integer arithmetic gives the same answer on every device).

import type { JobSpec, RuntimeInfo } from './index.ts';

export const MATH_SITE = 'math-pagewatt-com';

/** The reviewed trial-factoring runtime: packages/factor/runtime/trial-factor-<version>.js (node packages/factor/build.ts). */
export const TRIAL_FACTOR: RuntimeInfo = {
  kind: 'factor',
  format: 'program',
  // WebGPU only: the CPU port (200,000 candidates/s) would take about 11 minutes per task.
  backends: ['webgpu'],
  version: '1.1.0',
  url: 'https://cdn.pagewatt.com/runtimes/trial-factor-1.1.0.js',
  files: { module: 'trial-factor-1.1.0.js', sha256: { 'trial-factor-1.1.0.js': 'ee48cb277dce13757515f32aeb9aa70b87ebff2c73d4513bdea84f3370ab9bf7' } },
  tasks: { 'trial-factor': { input: 'text', output: 'text' } }
};
export const TRIAL_FACTOR_RUNTIME = 'trial-factor@1';
const SHA = TRIAL_FACTOR.files.sha256[TRIAL_FACTOR.files.module]!;
const BYTES = 10_000;

/** Market and credit unit of trial factoring: candidate factors tested (before the sieve). */
export const FACTOR_UNIT = { unit: 'candidate', marketUnit: 1e9, marketUnitLabel: '1 billion candidates' } as const;

/** A trial-factoring job's spec. Its inputs are FactorTask objects as JSON (packages/factor: plan()). */
export function factorSpec(name: string): JobSpec {
  return {
    spec: 'pagewatt/job@0.2',
    name,
    runtime: TRIAL_FACTOR_RUNTIME,
    task: 'trial-factor',
    model: { source: 'program', id: 'pagewatt/trial-factor', revision: TRIAL_FACTOR.version, files: {}, sha256: SHA, dtype: { webgpu: 'int32' }, bytes: { webgpu: BYTES } },
    source: { type: 'upload', object: 'trial-factor-tasks' },
    output: { kind: 'text', max_bytes: 4096 },
    verification: { duplicate_rate: 1, known_answer_rate: 0 },
    priority: 'low',
    modes: ['math'],
    visibility: 'public'
  } as unknown as JobSpec;
}

export const isFactorJob = (j: { runtime?: unknown }) => j.runtime === TRIAL_FACTOR_RUNTIME;

/** A trial-factoring job must be exactly what factorSpec makes (only the name varies). */
export function validateFactorJob(j: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const want = factorSpec(String(j.name)) as unknown as Record<string, unknown>;
  for (const k of new Set([...Object.keys(want), ...Object.keys(j)])) {
    if (k === 'name') continue;
    if (JSON.stringify(j[k]) !== JSON.stringify(want[k])) errors.push(`${k}: trial-factoring jobs take the fixed value from factorSpec()`);
  }
  return errors;
}

/** Candidates in one task's input (its "n"), for credits. */
export function factorUnits(input: string): number {
  try { const n = (JSON.parse(input) as { n?: unknown }).n; return typeof n === 'number' && n > 0 ? n : 0; } catch { return 0; }
}
