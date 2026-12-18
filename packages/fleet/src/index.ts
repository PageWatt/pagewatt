// @pagewatt/fleet: what a member's device needs to work on its organization's private jobs (SPEC §6.5).
// Loaded only by the dashboard's "Lend this device" page and the overnight app, never by runner.js on
// public sites.

import { taskInfo, type JobSpec } from '@pagewatt/spec';
import { decryptText, encryptResult, versionOf } from './crypto.ts';

export * from './crypto.ts';

/** Same shape as the runner's FleetHooks (kept structural so this package does not depend on the runner). */
export interface Hooks {
  paths: { lease: string; submit: string };
  headers(): Promise<Record<string, string>>;
  input(job: JobSpec, input: string): Promise<string>;
  output(job: JobSpec, taskId: string, output: unknown): Promise<unknown>;
  clear(): void;
}

export interface HookOptions {
  /** The current fleet token (short-lived; refresh it from the dashboard session). */
  token(): Promise<string>;
  /** The organization's data keys this device unwrapped, by version. Empty for hybrid-only fleets. */
  keys: Map<number, CryptoKey>;
  /** Version used to encrypt results (the newest). */
  version: number;
  /** Fetch with this device's own credentials (default: fetch with credentials: 'include'). */
  fetcher?: typeof fetch;
}

const bytesToDataUrl = async (r: Response) => {
  const mime = r.headers.get('content-type')?.split(';')[0] || 'application/octet-stream';
  const u = new Uint8Array(await r.arrayBuffer());
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(s)}`;
};

/**
 * Hooks for the runner. e2e jobs: inputs are decrypted here and results encrypted before they leave.
 * Hybrid jobs: inputs are fetched from the organization's own URLs with this browser's credentials,
 * and results are posted to the job's results_url; PageWatt only receives { ack: true }.
 */
export function fleetHooks(o: HookOptions): Hooks {
  const get = o.fetcher ?? ((u: RequestInfo | URL, i?: RequestInit) => fetch(u, { credentials: 'include', ...i }));
  return {
    paths: { lease: '/v1/fleet/lease', submit: '/v1/fleet/submit' },
    async headers() { return { authorization: `Fleet ${await o.token()}` }; },
    async input(job, input) {
      if (job.fleet?.data === 'hybrid') {
        const r = await get(input);
        if (!r.ok) throw new Error(`input fetch failed (${r.status})`);
        return taskInfo(job).input === 'text' ? r.text() : bytesToDataUrl(r);
      }
      if (versionOf(input) === null) throw new Error('private input is not encrypted: refused');
      return decryptText(o.keys, input);
    },
    async output(job, taskId, output) {
      if (job.fleet?.data === 'hybrid') {
        const r = await get(job.fleet.results_url!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ job: job.name, task: taskId, output }) });
        if (!r.ok) throw new Error(`results endpoint answered ${r.status}`);
        return { ack: true };
      }
      const key = o.keys.get(o.version);
      if (!key) throw new Error('no data key on this device');
      return encryptResult(key, o.version, output);
    },
    clear() { /* inputs live only in the runner's current lease; the runner drops its sandbox and caches */ }
  };
}
