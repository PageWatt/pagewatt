// The CDN build's worker: worker-<hash>.js, served next to runner.js, is fetched when work first starts and runs
// only if its SHA-256 equals the hash built into runner.js. The name carries the hash, so a cached runner.js always
// asks for its own worker. A changed or substituted file is refused, so the code that runs
// in the sandbox is always the reviewed code shipped with this runner.js.
declare const __WORKER_SHA256__: string;

const file = `worker-${__WORKER_SHA256__.slice(0, 16)}.js`;
let url = 'https://cdn.pagewatt.com/' + file;
let source: Promise<string> | null = null;

/** base: the folder of runner.js. */
export function setWorkerUrl(base: string) { url = new URL(file, base).href; }

async function load(): Promise<string> {
  const r = await fetch(url, { credentials: 'omit' });
  if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
  const bytes = await r.arrayBuffer();
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
  if (hash !== __WORKER_SHA256__) throw new Error(`${file} does not match this runner.js`);
  return URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
}

export async function makeWorker(): Promise<Worker> {
  source ??= load();
  source.catch(() => { source = null; }); // a failed download is tried again next time
  return new Worker(await source, { type: 'module', name: 'pagewatt' });
}
