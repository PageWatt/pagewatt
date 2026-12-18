// "Manage downloads": what PageWatt keeps in this browser for this site, as two lists the visitor can
// tick and delete: Models (downloaded AI files, grouped by model) and Jobs (what this browser worked on,
// and the small local data that goes with it). Browsers keep a separate storage box per site, so a page
// sees and deletes only its own site's data. This file is the plain logic (no DOM), tested in
// test/manage.test.ts; the panel is manage-ui.ts, served as cdn.pagewatt.com/manage.js.
// Docs: pagewatt.com/docs/wipe/

/** One thing to delete. "field": one property (object) or element (array) of a JSON value in localStorage. */
export type Part =
  | { t: 'cache'; cache: string; url: string }
  | { t: 'idbKey'; db: string; store: string; key: string }
  | { t: 'idb'; db: string }
  | { t: 'local'; key: string }
  | { t: 'field'; key: string; field: string };

export interface Item {
  id: string;
  col: 'models' | 'jobs';
  title: string;
  /** Short facts shown under the title (runtime, file count, tasks…). */
  meta: string[];
  /** Size on disk in bytes; null when the browser can't tell. */
  bytes: number | null;
  /** The size is an estimate (some files have no recorded size). */
  approx?: boolean;
  lastUsed: number | null;
  /** A warning shown before deleting it (e.g. a fleet device key). */
  warn?: string;
  parts: Part[];
}

/** What the runner records per job in localStorage "pagewatt:jobs" (keyed "<site>|<job name>"). */
export interface JobRecord {
  /** Job name. */ n: string;
  /** Preset or task. */ k: string;
  /** Mode: own, exchange, cause, market, platform or fleet. */ m: string;
  /** Tasks done by this browser. */ d: number;
  /** Last used (ms since epoch). */ t: number;
  /** Model id. */ i: string;
  /** Model sha256 (speed measurements are keyed by it). */ h: string;
  /** Runtime, e.g. transformers.js@3. */ r: string;
  /** Model download size in bytes. */ b: number;
}

export interface Scan {
  /** Files in the Cache API caches PageWatt owns on this site. */
  files: Array<{ cache: string; url: string; bytes: number | null }>;
  /** Entries in IndexedDB model stores (WebLLM keeps its files there), already limited to PageWatt's models. */
  idbKeys: Array<{ db: string; store: string; key: string }>;
  /** PageWatt's own IndexedDB databases (names starting with "pagewatt"). */
  dbs: string[];
  /** PageWatt's localStorage entries (names starting with "pagewatt:" / "pagewatt-"). */
  local: Record<string, string>;
  /** WebLLM model library URL → model id (they are not on Hugging Face). */
  libs?: Record<string, string>;
}

const HF = /^https:\/\/huggingface\.co\/([^/]+\/[^/]+)\/resolve\//;
const NPM = /^https:\/\/cdn\.jsdelivr\.net\/npm\/((?:@[^/]+\/)?[^/@]+@[^/]+)\//;

/** Which model (or runtime) a cached file belongs to. */
export function ownerOf(url: string, libs: Record<string, string> = {}): { id: string; kind: 'model' | 'runtime' | 'other' } {
  const hf = HF.exec(url);
  if (hf) return { id: hf[1]!, kind: 'model' };
  if (libs[url]) return { id: libs[url]!, kind: 'model' };
  const npm = NPM.exec(url);
  if (npm) return { id: npm[1]!, kind: 'runtime' };
  let host = url;
  try { host = new URL(url).host; } catch { /* not a URL */ }
  return { id: host, kind: 'other' };
}

/** A readable runtime name from a job's runtime id, or a guess from the file names. */
export function runtimeOf(record: string | undefined, urls: string[]): string {
  const r = record ?? '';
  if (r.startsWith('transformers') || urls.some(u => /\.onnx(\?|$)|onnx\//.test(u))) return 'transformers.js (ONNX)';
  if (r.startsWith('wllama') || urls.some(u => /\.gguf(\?|$)/.test(u))) return 'wllama (GGUF)';
  if (r.startsWith('webllm') || urls.some(u => /-MLC\/|mlc-chat-config|ndarray-cache|params_shard|\.wasm$/.test(u))) return 'WebLLM (MLC)';
  return r || 'AI model';
}

const parse = <T>(s: string | undefined, fallback: T): T => { try { return s ? JSON.parse(s) as T : fallback; } catch { return fallback; } };
/** localStorage keeps UTF-16: about 2 bytes per character. */
const localBytes = (k: string, v: string | undefined) => (k.length + (v?.length ?? 0)) * 2;

export const jobRecords = (local: Record<string, string>): Record<string, JobRecord> => {
  const all = parse<Record<string, JobRecord>>(local['pagewatt:jobs'], {});
  return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
};

/** Groups cached files (Cache API and IndexedDB) by model: one row per model, one per runtime. */
export function modelItems(scan: Scan): Item[] {
  const jobs = Object.values(jobRecords(scan.local));
  const groups = new Map<string, { kind: 'model' | 'runtime' | 'other'; urls: string[]; parts: Part[]; bytes: number; unknown: number }>();
  const add = (url: string, part: Part, bytes: number | null) => {
    const o = ownerOf(url, scan.libs);
    const key = `${o.kind}:${o.id}`;
    const g = groups.get(key) ?? { kind: o.kind, urls: [], parts: [], bytes: 0, unknown: 0 };
    g.urls.push(url); g.parts.push(part);
    if (bytes === null) g.unknown++; else g.bytes += bytes;
    groups.set(key, g);
  };
  for (const f of scan.files) add(f.url, { t: 'cache', cache: f.cache, url: f.url }, f.bytes);
  for (const k of scan.idbKeys) add(k.key, { t: 'idbKey', db: k.db, store: k.store, key: k.key }, null);
  const out: Item[] = [];
  for (const [key, g] of groups) {
    const id = key.slice(key.indexOf(':') + 1);
    const used = jobs.filter(j => j.i === id);
    const lastUsed = used.length ? Math.max(...used.map(j => j.t)) : null;
    // Files without a known size (WebLLM's IndexedDB): the model's recorded download size stands in.
    const recorded = Math.max(0, ...used.map(j => j.b || 0));
    let bytes: number | null = g.bytes, approx = false;
    if (g.unknown) {
      approx = true;
      if (g.unknown === g.urls.length) bytes = recorded || null;
      else bytes = Math.max(g.bytes, recorded) || g.bytes;
    }
    const files = `${g.urls.length} file${g.urls.length === 1 ? '' : 's'}`;
    if (g.kind === 'model') {
      out.push({
        id: `model:${id}`, col: 'models', title: id, meta: [runtimeOf(used[0]?.r, g.urls), files], bytes, approx, lastUsed,
        parts: [...g.parts, { t: 'field', key: 'pagewatt:cached', field: id }]
      });
    } else if (g.kind === 'runtime') {
      out.push({ id: `runtime:${id}`, col: 'models', title: `AI runtime ${id}`, meta: ['Engine shared by the models above', files], bytes, approx, lastUsed: null, parts: g.parts });
    } else {
      out.push({ id: `other:${id}`, col: 'models', title: `Other files from ${id}`, meta: [files], bytes, approx, lastUsed: null, parts: g.parts });
    }
  }
  const rank = { model: 0, runtime: 1, other: 2 } as Record<string, number>;
  return out.sort((a, b) => (rank[a.id.split(':')[0]!]! - rank[b.id.split(':')[0]!]!) || (b.bytes ?? 0) - (a.bytes ?? 0));
}

const KIND: Record<string, string> = {
  embed: 'Search index (embeddings)', transcribe: 'Transcription', translate: 'Translation', generate: 'Text generation',
  'feature-extraction': 'Search index (embeddings)', 'automatic-speech-recognition': 'Transcription', 'image-to-text': 'Image descriptions',
  'text-classification': 'Text labels', 'zero-shot-classification': 'Topic labels', summarization: 'Summaries', 'linear-score': 'Encrypted scores'
};
const MODE: Record<string, string> = {
  own: "this site's own work", exchange: 'for another site', cause: 'for an open-data cause', market: 'for a paying customer',
  platform: "PageWatt's public-data share", fleet: "your organization's private fleet"
};

/** One row per job this browser worked on, plus the other local data (settings, fleet key, restore keys). */
export function jobItems(scan: Scan): Item[] {
  const records = jobRecords(scan.local);
  const rates = parse<Record<string, number>>(scan.local['pagewatt:rates'], {});
  const claimed = new Set<string>();
  const out: Item[] = [];
  for (const [k, r] of Object.entries(records)) {
    const rateKeys = Object.keys(rates).filter(x => r.h && x.startsWith(r.h + '|'));
    rateKeys.forEach(x => claimed.add(x));
    out.push({
      id: `job:${k}`, col: 'jobs', title: r.n || 'Job',
      meta: [KIND[r.k] ?? (r.k || 'AI job').replace(/-/g, ' '), MODE[r.m] ?? r.m, `${r.d || 0} task${r.d === 1 ? '' : 's'} done`].filter(Boolean),
      bytes: localBytes(k, JSON.stringify(r)) + rateKeys.length * 160, lastUsed: r.t || null,
      parts: [{ t: 'field', key: 'pagewatt:jobs', field: k }, ...rateKeys.map(x => ({ t: 'field' as const, key: 'pagewatt:rates', field: x }))]
    });
  }
  out.sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
  for (const [k, v] of Object.entries(scan.local)) {
    const m = /^pagewatt:restore:(.+)$/.exec(k);
    if (!m) continue;
    out.push({
      id: `restore:${m[1]}`, col: 'jobs', title: `Name-restore key for job ${m[1]}`, meta: ['Fragmented job: puts the real names back into its results'],
      bytes: localBytes(k, v), lastUsed: null, parts: [{ t: 'local', key: k }],
      warn: 'Without it (or your downloaded copy), the results of this job can no longer be restored.'
    });
  }
  if (scan.dbs.includes('pagewatt-fleet') || scan.local['pagewatt:fleet-paired'] !== undefined) {
    out.push({
      id: 'fleet', col: 'jobs', title: 'Private fleet device key', meta: ["Lets this device do its organization's private work"],
      bytes: scan.local['pagewatt:fleet-paired'] !== undefined ? localBytes('pagewatt:fleet-paired', scan.local['pagewatt:fleet-paired']) : null, lastUsed: null,
      parts: [...(scan.dbs.includes('pagewatt-fleet') ? [{ t: 'idb' as const, db: 'pagewatt-fleet' }] : []),
        ...(scan.local['pagewatt:fleet-paired'] !== undefined ? [{ t: 'local' as const, key: 'pagewatt:fleet-paired' }] : [])],
      warn: 'This device leaves the private fleet: it must be enrolled again to work for your organization.'
    });
  }
  for (const db of scan.dbs.filter(d => d !== 'pagewatt-fleet'))
    out.push({ id: `db:${db}`, col: 'jobs', title: `Stored data: ${db}`, meta: ['IndexedDB database'], bytes: null, lastUsed: null, parts: [{ t: 'idb', db }] });
  // Everything else: the answer to the banner, the random key, counters, unclaimed speed measurements.
  const rest: Part[] = [];
  let bytes = 0;
  for (const [k, v] of Object.entries(scan.local)) {
    if (k === 'pagewatt:jobs' || k === 'pagewatt:fleet-paired' || k.startsWith('pagewatt:restore:')) continue;
    if (k === 'pagewatt:rates') {
      for (const x of Object.keys(rates).filter(x => !claimed.has(x))) { rest.push({ t: 'field', key: k, field: x }); bytes += 160; }
      continue;
    }
    rest.push({ t: 'local', key: k }); bytes += localBytes(k, v);
  }
  if (rest.length) out.push({
    id: 'settings', col: 'jobs', title: 'Your answer, random key and counters', meta: ['The banner asks again on your next visit'],
    bytes, lastUsed: null, parts: rest
  });
  return out;
}

export const items = (scan: Scan): Item[] => [...modelItems(scan), ...jobItems(scan)];

/** The parts to delete for a selection, without duplicates or parts already covered by a bigger one. */
export function plan(all: Item[], selected: Iterable<string>): { parts: Part[]; bytes: number; approx: boolean; count: number } {
  const ids = new Set(selected);
  const chosen = all.filter(i => ids.has(i.id));
  const seen = new Set<string>(), parts: Part[] = [];
  for (const p of chosen.flatMap(i => i.parts)) {
    const k = JSON.stringify(p);
    if (!seen.has(k)) { seen.add(k); parts.push(p); }
  }
  const wholeKeys = new Set(parts.flatMap(p => (p.t === 'local' ? [p.key] : [])));
  const wholeDbs = new Set(parts.flatMap(p => (p.t === 'idb' ? [p.db] : [])));
  return {
    parts: parts.filter(p => !(p.t === 'field' && wholeKeys.has(p.key)) && !(p.t === 'idbKey' && wholeDbs.has(p.db))),
    bytes: chosen.reduce((s, i) => s + (i.bytes ?? 0), 0),
    approx: chosen.some(i => i.approx || i.bytes === null),
    count: chosen.length
  };
}

interface KeyStore { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }
export interface ApplyEnv {
  local?: KeyStore | null;
  caches?: { open(name: string): Promise<{ delete(url: string): Promise<boolean> }> } | null;
  /** Deletes keys from an IndexedDB object store. */
  deleteKeys?: (db: string, store: string, keys: string[]) => Promise<void>;
  deleteDb?: (db: string) => Promise<void>;
}

/** Deletes the planned parts. Resolves to how many parts were removed. Never throws: a part that fails is skipped. */
export async function apply(parts: Part[], env: ApplyEnv): Promise<number> {
  let n = 0;
  const fields = new Map<string, string[]>(), keys = new Map<string, string[]>();
  for (const p of parts) {
    try {
      if (p.t === 'local') { env.local?.removeItem(p.key); n++; }
      else if (p.t === 'field') fields.set(p.key, [...(fields.get(p.key) ?? []), p.field]);
      else if (p.t === 'cache') { await (await env.caches?.open(p.cache))?.delete(p.url); n++; }
      else if (p.t === 'idbKey') keys.set(`${p.db}\n${p.store}`, [...(keys.get(`${p.db}\n${p.store}`) ?? []), p.key]);
      else if (p.t === 'idb') { await env.deleteDb?.(p.db); n++; }
    } catch { /* skipped */ }
  }
  for (const [k, drop] of fields) {
    try {
      const v = JSON.parse(env.local?.getItem(k) ?? 'null') as unknown;
      let next: unknown;
      if (Array.isArray(v)) next = v.filter(x => !drop.includes(String(x)));
      else if (v && typeof v === 'object') next = Object.fromEntries(Object.entries(v).filter(([f]) => !drop.includes(f)));
      else continue;
      const empty = Array.isArray(next) ? next.length === 0 : Object.keys(next as object).length === 0;
      if (empty) env.local?.removeItem(k); else env.local?.setItem(k, JSON.stringify(next));
      n += drop.length;
    } catch { /* skipped */ }
  }
  for (const [k, list] of keys) {
    const [db, store] = k.split('\n') as [string, string];
    try { await env.deleteKeys?.(db, store, list); n += list.length; } catch { /* skipped */ }
  }
  return n;
}

export const mb = (bytes: number | null, approx = false) =>
  bytes === null ? 'size unknown' : `${approx ? 'about ' : ''}${bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : bytes < 1e9 ? `${Math.round(bytes / 1e6)} MB` : `${(bytes / 1e9).toFixed(1)} GB`}`;
