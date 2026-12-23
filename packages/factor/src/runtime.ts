// Entry of the trial-factoring runtime file (runtime/trial-factor-<version>.js), loaded by the PageWatt
// worker only for math tasks and checked against the sha256 pinned in @pagewatt/spec (TRIAL_FACTOR).
export { checkTask } from './plan.ts';
export { runCpu } from './cpu.ts';
export { gpuFactor } from './gpu.ts';
