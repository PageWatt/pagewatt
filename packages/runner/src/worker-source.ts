// Where the sandboxed worker comes from. This default inlines it in the bundle (the dashboard and the overnight
// app). The CDN build of runner.js swaps in worker-remote.ts (vite.config.ts), which loads worker.js only after
// the visitor agrees, so that every page view downloads a smaller runner.js.
import SandboxWorker from './worker.ts?worker&inline';

/** The folder of runner.js, where worker-<hash>.js sits; only worker-remote.ts uses it. */
export function setWorkerUrl(_base: string) {}

export async function makeWorker(): Promise<Worker> {
  return new SandboxWorker();
}
