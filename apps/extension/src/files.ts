// The shared model files: one copy for every PageWatt site. A file is stored under its SHA-256 and only after its
// content was checked against it, so no site can put something else in its place. Only files of Hugging Face models
// at an exact commit are accepted, and the least recently used ones make room when the limit is reached.
// The extension never runs these files: it hands their bytes to the page, whose sandbox checks the hash again.

import { sha256Hex } from '@pagewatt/spec';

const MODEL_FILE = /^https:\/\/huggingface\.co\/([A-Za-z0-9][\w.-]*\/[\w.-]+)\/resolve\/[0-9a-f]{40}\/((?:[\w-][\w.-]*\/)*[\w-][\w.-]*)$/;
const PREFIX = 'file:';
export const CACHE = 'pagewatt-shared';
export interface FileRecord { model: string; path: string; bytes: number; used: number }

export interface Env {
  cache: Pick<Cache, 'match' | 'put' | 'delete'>;
  /** chrome.storage.local: one key per file, so that two tabs never overwrite each other's list. */
  store: { get(k: null): Promise<Record<string, unknown>>; set(v: Record<string, unknown>): Promise<void>; remove(k: string): Promise<void> };
  fetch: (url: string) => Promise<Response>;
  now: () => number;
}

const keyOf = (sha: string) => `https://shared.pagewatt.invalid/${sha}`; // an address that can't exist: only a cache key

export class SharedFiles {
  constructor(private env: Env) {}

  async list(): Promise<Array<FileRecord & { sha: string }>> {
    return Object.entries(await this.env.store.get(null)).filter(([k]) => k.startsWith(PREFIX))
      .map(([k, v]) => ({ sha: k.slice(PREFIX.length), ...(v as FileRecord) }));
  }

  /** The file's bytes, from the shared copy or downloaded once; null when this store can't or shouldn't hold it. */
  async get(url: unknown, sha: unknown, limitBytes: number, onBytes: (n: number) => void = () => {}): Promise<ArrayBuffer | null> {
    const m = typeof url === 'string' ? MODEL_FILE.exec(url) : null;
    if (!m || typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) return null;
    const record = (bytes: number) => this.env.store.set({ [PREFIX + sha]: { model: m[1]!, path: m[2]!, bytes, used: this.env.now() } satisfies FileRecord });
    const hit = await this.env.cache.match(keyOf(sha));
    if (hit) { const buf = await hit.arrayBuffer(); await record(buf.byteLength); return buf; }

    const r = await this.env.fetch(url as string);
    if (!r.ok || !r.body || Number(r.headers.get('content-length') ?? 0) > limitBytes) { await r.body?.cancel(); return null; }
    const parts: Uint8Array[] = [], reader = r.body.getReader();
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limitBytes) { await reader.cancel(); return null; }
      parts.push(value); onBytes(value.byteLength);
    }
    const buf = await new Blob(parts as BlobPart[]).arrayBuffer();
    if ((await sha256Hex(buf)) !== sha) return null;
    try {
      await this.makeRoom(limitBytes - size);
      await this.env.cache.put(keyOf(sha), new Response(buf));
      await record(size);
    } catch { /* disk full: the page still gets the file */ }
    return buf;
  }

  /** Deletes the least recently used files until the rest takes at most `bytes`. */
  async makeRoom(bytes: number): Promise<void> {
    const files = (await this.list()).sort((a, b) => b.used - a.used);
    let kept = 0;
    for (const f of files) { if (kept + f.bytes <= bytes) kept += f.bytes; else await this.remove(f.sha); }
  }
  async remove(sha: string): Promise<void> { await this.env.cache.delete(keyOf(sha)); await this.env.store.remove(PREFIX + sha); }
}

export const sharedFiles = async () => new SharedFiles({
  cache: await caches.open(CACHE), store: chrome.storage.local, now: Date.now,
  fetch: url => fetch(url, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' })
});
