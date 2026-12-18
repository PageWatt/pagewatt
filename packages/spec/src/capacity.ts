// Fractional work: match each piece of work to what one browser can do.
//
// A job is split into small tasks (one input chunk each: a passage, 30 s of audio, an image).
// A lease hands a browser as many tasks as it can finish in a few seconds, and only for models
// it can hold and download within its budget. Every visitor contributes a small, safe slice.

import type { Backend, DType, JobSpec } from './index.ts';
import { dtypeOfFile } from './pin.ts';

/** Seconds of busy work one lease should take on the device it goes to. Short: a closed tab loses little. */
export const LEASE_TARGET_SECONDS = 5;
/** Most tasks in one lease, however fast the device. */
export const LEASE_MAX_TASKS = 32;
/** Default download budget for one model on one site (browsers re-download per site). 320 MB fits
 *  the French transcription preset (whisper-small, 303 MB on GPU); the banner shows the size first. */
export const DEFAULT_DOWNLOAD_BUDGET_MB = 320;

/** dtypes that need 16-bit float support on the GPU (WebGPU "shader-f16"). */
const F16 = new Set(['fp16', 'q4f16']);

/** Model size limits by device memory (navigator.deviceMemory, which browsers cap at 8 GB). */
export function memoryLimitMB(memoryGB: number | null | undefined, backend: Backend): number {
  const gb = memoryGB ?? 0;
  const tier = gb >= 8 ? 2 : gb >= 4 ? 1 : 0;
  // NLLB-200 (1.27 GB, two large graphs) crashed the GPU of a 16 GB laptop; ~1 GB vit-gpt2 loaded (bench, Dec 2026).
  return backend === 'webgpu' ? [150, 400, 1000][tier]! : [100, 250, 600][tier]!;
}

/**
 * Files the runtime actually loads for one backend's dtype: root configs, plus the graphs in that
 * precision, minus the separate decoders when a merged decoder exists (transformers.js uses the merged one).
 */
export function loadedFiles(dtype: DType, files: string[]): string[] {
  const graphs = files.filter(f => dtypeOfFile(f) !== null);
  const configs = files.filter(f => dtypeOfFile(f) === null);
  const part = (f: string) => f.replace(/^onnx\//, '').replace(/\.onnx(_data(_\d+)?)?$/, '').replace(/_(fp16|quantized|int8|uint8|q4f16|q4|bnb4)$/, '');
  const wanted = (f: string) => {
    const d = dtypeOfFile(f)!, p = part(f);
    return typeof dtype === 'string' ? d === dtype : dtype[p] === d;
  };
  let chosen = graphs.filter(wanted);
  if (chosen.some(f => part(f) === 'decoder_model_merged'))
    chosen = chosen.filter(f => part(f) !== 'decoder_model' && part(f) !== 'decoder_with_past_model');
  return [...configs, ...chosen].sort();
}

export interface DeviceProfile {
  /** navigator.deviceMemory in GB, if the browser reports it. */
  memoryGB?: number | null;
  /** WebGPU adapter supports "shader-f16". */
  shaderF16?: boolean;
  /** The contributor's per-model download budget for this site. */
  downloadBudgetMB?: number;
  /** Models (model.id) this browser already holds in its verified cache: no download, so no budget check. */
  cachedModels?: string[];
  /** The browser can run the FHE runtime (WebAssembly exception handling, exnref): encrypted jobs (SPEC §6.6). */
  fhe?: boolean;
}

export interface Fit { ok: boolean; reason?: string; mb?: number }

/** Can this device run this job on this backend? */
export function fitsDevice(job: JobSpec, backend: Backend, device: DeviceProfile): Fit {
  const dtype = job.model.dtype[backend];
  if (dtype === undefined) return { ok: false, reason: `the job has no ${backend} build` };
  const names = typeof dtype === 'string' ? [dtype] : Object.values(dtype);
  if (backend === 'webgpu' && names.some(n => F16.has(n)) && !device.shaderF16)
    return { ok: false, reason: 'needs 16-bit GPU math (shader-f16), which this GPU lacks' };
  const bytes = job.model.bytes?.[backend];
  if (bytes === undefined) return { ok: false, reason: 'model size unknown (re-pin the job)' };
  const mb = bytes / 1e6;
  const budget = device.downloadBudgetMB ?? DEFAULT_DOWNLOAD_BUDGET_MB;
  const cached = device.cachedModels?.includes(job.model.id) ?? false;
  if (mb > budget && !cached) return { ok: false, mb, reason: `${Math.round(mb)} MB download is over this site's ${budget} MB budget` };
  const limit = memoryLimitMB(device.memoryGB, backend);
  if (mb > limit) return { ok: false, mb, reason: `${Math.round(mb)} MB model is too big for this device (limit ${limit} MB)` };
  return { ok: true, mb };
}

/**
 * How many tasks to lease to a device, from its measured busy rate for this model and backend
 * (tasks per second of work, rests excluded). Unknown rate: 1 task, which measures it.
 */
export function leaseSize(busyTasksPerSecond: number | undefined, targetSeconds = LEASE_TARGET_SECONDS, max = LEASE_MAX_TASKS): number {
  if (!busyTasksPerSecond || !Number.isFinite(busyTasksPerSecond) || busyTasksPerSecond <= 0) return 1;
  return Math.max(1, Math.min(max, Math.floor(busyTasksPerSecond * targetSeconds)));
}

/** Busy rate from a capped measurement: a 30% cap delivers 30% of the busy rate. */
export const busyRate = (cappedTasksPerSecond: number, capPercent: number) => cappedTasksPerSecond * 100 / capPercent;
