// Page-side handle on the sandboxed worker. The worker runs from a blob URL, which works from any site (a worker
// must otherwise be same-origin): inlined in the bundle, or, for cdn.pagewatt.com/runner.js, worker.js checked
// against its pinned hash (worker-source.ts, worker-remote.ts). Messages wait until the worker exists.

import type { Backend, JobSpec } from '@pagewatt/spec';
import { makeWorker } from './worker-source.ts';
import type { FromSandbox, Mirror, RunOutcome, SandboxInput, ToSandbox } from './protocol.ts';

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

export class Sandbox {
  private worker: Worker | null = null;
  private queue: Array<[unknown, Transferable[]]> = [];
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private dead: string | null = null;
  /** Download progress of the model being loaded. */
  onProgress: (loadedBytes: number, totalBytes: number) => void = () => {};

  /** files: a line to the browser extension's shared model files (extension.ts). */
  constructor(files?: MessagePort) {
    if (files) this.queue.push([{ type: 'files' } satisfies ToSandbox, [files]]);
    makeWorker().then(w => this.attach(w), (e: Error) => this.kill(e.message || 'the worker could not start'));
  }

  private attach(w: Worker) {
    if (this.dead) return w.terminate();
    this.worker = w;
    w.onmessage = (e: MessageEvent<FromSandbox>) => {
      const m = e.data;
      if (m.type === 'progress') return this.onProgress(m.loadedBytes, m.totalBytes);
      if (m.type === 'fatal') return this.kill(m.message);
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.type === 'failed') p.reject(new Error(m.message));
      else if (m.type === 'loaded') p.resolve(m.seconds);
      else p.resolve({ outcomes: m.outcomes, busySeconds: m.busySeconds });
    };
    w.onerror = e => { e.preventDefault(); this.kill(e.message || 'the worker crashed'); };
    for (const [m, t] of this.queue) w.postMessage(m, t);
    this.queue = [];
  }

  private post(msg: unknown, transfer: Transferable[] = []) {
    if (this.worker) this.worker.postMessage(msg, transfer);
    else this.queue.push([msg, transfer]);
  }

  get alive() { return this.dead === null; }

  private call<T>(msg: Extract<ToSandbox, { id: number }>, transfer: Transferable[] = []): Promise<T> {
    if (this.dead) return Promise.reject(new Error(this.dead));
    return new Promise<T>((resolve, reject) => {
      this.pending.set(msg.id, { resolve, reject });
      this.post(msg, transfer);
    });
  }

  /** Loads the job's model on a backend. Resolves with load seconds (0 if already loaded). */
  load(job: JobSpec, backend: Backend, mirror?: Mirror, fheKey?: string): Promise<number> {
    return this.call({ type: 'load', id: this.nextId++, job, backend, mirror, fheKey });
  }

  run(inputs: SandboxInput[]): Promise<{ outcomes: RunOutcome[]; busySeconds: number }> {
    const transfer = inputs.filter((x): x is Float32Array => x instanceof Float32Array).map(x => x.buffer as ArrayBuffer);
    return this.call({ type: 'run', id: this.nextId++, inputs }, transfer);
  }

  /** Stops all work immediately and frees the GPU/CPU. */
  kill(reason = 'stopped') {
    if (this.dead) return;
    this.dead = reason;
    this.worker?.terminate();
    this.queue = [];
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
  }
}
