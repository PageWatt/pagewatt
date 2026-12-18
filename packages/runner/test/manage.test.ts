import { describe, expect, it } from 'vitest';
import { apply, items, jobItems, mb, modelItems, ownerOf, plan, type JobRecord, type Scan } from '../src/manage.ts';

const HF = 'https://huggingface.co';
const TF = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/';
const LIB = 'https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/x/SmolLM2-360M-Instruct-q4f16_1_cs1k-webgpu.wasm';

const job = (over: Partial<JobRecord>): JobRecord => ({ n: 'Search index', k: 'embed', m: 'own', d: 12, t: Date.now() - 864e5 * 3, i: 'Xenova/all-MiniLM-L6-v2', h: 'aaa', r: 'transformers.js@3', b: 23e6, ...over });

function sample(): Scan {
  return {
    files: [
      { cache: 'pagewatt-files', url: `${HF}/Xenova/all-MiniLM-L6-v2/resolve/abc/onnx/model_quantized.onnx`, bytes: 22e6 },
      { cache: 'pagewatt-files', url: `${HF}/Xenova/all-MiniLM-L6-v2/resolve/abc/tokenizer.json`, bytes: 1e6 },
      { cache: 'pagewatt-files', url: `${HF}/onnx-community/moonshine-tiny-ONNX/resolve/def/onnx/encoder.onnx`, bytes: 30e6 },
      { cache: 'pagewatt-files', url: `${TF}transformers.min.js`, bytes: 1e6 },
      { cache: 'pagewatt-files', url: `${TF}ort-wasm-simd-threaded.jsep.wasm`, bytes: 20e6 },
      { cache: 'pagewatt-files', url: LIB, bytes: 4e6 }
    ],
    idbKeys: [
      { db: 'webllm/model', store: 'urls', key: `${HF}/mlc-ai/SmolLM2-360M-Instruct-q4f16_1-MLC/resolve/main/params_shard_0.bin` },
      { db: 'webllm/config', store: 'urls', key: `${HF}/mlc-ai/SmolLM2-360M-Instruct-q4f16_1-MLC/resolve/main/mlc-chat-config.json` }
    ],
    dbs: ['pagewatt-fleet'],
    local: {
      'pagewatt:consent': 'yes:own', 'pagewatt:key': 'k'.repeat(24), 'pagewatt:done': '40',
      'pagewatt:cached': JSON.stringify(['Xenova/all-MiniLM-L6-v2', 'mlc-ai/SmolLM2-360M-Instruct-q4f16_1-MLC']),
      'pagewatt:rates': JSON.stringify({ 'aaa|webgpu': 30, 'bbb|wasm': 2, 'zzz|webgpu': 1 }),
      'pagewatt:jobs': JSON.stringify({
        'demo|Search index': job({}),
        'demo|Summaries': job({ n: 'Summaries', k: 'generate', m: 'cause', d: 1, t: Date.now(), i: 'mlc-ai/SmolLM2-360M-Instruct-q4f16_1-MLC', h: 'bbb', r: 'webllm@0.2', b: 270e6 })
      }),
      'pagewatt:restore:job-7': '{"map":{}}',
      'pagewatt:fleet-paired': '{"device":"d"}'
    },
    libs: { [LIB]: 'mlc-ai/SmolLM2-360M-Instruct-q4f16_1-MLC' }
  };
}

describe('grouping files into models', () => {
  it('knows who owns a file', () => {
    expect(ownerOf(`${HF}/org/name/resolve/rev/a/b.onnx`)).toEqual({ id: 'org/name', kind: 'model' });
    expect(ownerOf(`${TF}x.wasm`)).toEqual({ id: '@huggingface/transformers@3.8.1', kind: 'runtime' });
    expect(ownerOf('https://cdn.jsdelivr.net/npm/node-seal@7.1.0/dist/seal.js')).toEqual({ id: 'node-seal@7.1.0', kind: 'runtime' });
    expect(ownerOf(LIB, { [LIB]: 'mlc-ai/m' })).toEqual({ id: 'mlc-ai/m', kind: 'model' });
    expect(ownerOf('https://example.org/x')).toEqual({ id: 'example.org', kind: 'other' });
  });

  it('one row per model across caches and IndexedDB, then runtimes', () => {
    const m = modelItems(sample());
    expect(m.map(i => i.id)).toEqual([
      'model:mlc-ai/SmolLM2-360M-Instruct-q4f16_1-MLC', 'model:onnx-community/moonshine-tiny-ONNX', 'model:Xenova/all-MiniLM-L6-v2',
      'runtime:@huggingface/transformers@3.8.1'
    ]);
    const mini = m.find(i => i.id === 'model:Xenova/all-MiniLM-L6-v2')!;
    expect(mini.bytes).toBe(23e6);
    expect(mini.approx).toBe(false);
    expect(mini.meta).toEqual(['transformers.js (ONNX)', '2 files']);
    expect(mini.lastUsed).toBeGreaterThan(0);
    expect(mini.parts).toContainEqual({ t: 'field', key: 'pagewatt:cached', field: 'Xenova/all-MiniLM-L6-v2' });
    // WebLLM: the library (Cache API) and the weights (IndexedDB, no size) are one model; the size is the recorded download.
    const smol = m[0]!;
    expect(smol.parts.filter(p => p.t === 'idbKey')).toHaveLength(2);
    expect(smol.parts).toContainEqual({ t: 'cache', cache: 'pagewatt-files', url: LIB });
    expect(smol.bytes).toBe(270e6);
    expect(smol.approx).toBe(true);
    expect(smol.meta[0]).toBe('WebLLM (MLC)');
    const moon = m.find(i => i.id.includes('moonshine'))!;
    expect(moon.lastUsed).toBeNull();
    expect(m.at(-1)!.bytes).toBe(21e6);
  });

  it('nothing stored: no rows', () => {
    expect(items({ files: [], idbKeys: [], dbs: [], local: {} })).toEqual([]);
  });
});

describe('jobs and local data', () => {
  it('one row per job with its speed measurements, then restore keys, fleet key and settings', () => {
    const j = jobItems(sample());
    expect(j.map(i => i.id)).toEqual(['job:demo|Summaries', 'job:demo|Search index', 'restore:job-7', 'fleet', 'settings']);
    expect(j[0]!.meta).toEqual(['Text generation', 'for an open-data cause', '1 task done']);
    expect(j[1]!.parts).toEqual([{ t: 'field', key: 'pagewatt:jobs', field: 'demo|Search index' }, { t: 'field', key: 'pagewatt:rates', field: 'aaa|webgpu' }]);
    expect(j[2]!.warn).toMatch(/restored/);
    expect(j[3]!.parts).toEqual([{ t: 'idb', db: 'pagewatt-fleet' }, { t: 'local', key: 'pagewatt:fleet-paired' }]);
    const settings = j[4]!;
    expect(settings.parts).toContainEqual({ t: 'local', key: 'pagewatt:consent' });
    expect(settings.parts).toContainEqual({ t: 'field', key: 'pagewatt:rates', field: 'zzz|webgpu' });
    expect(settings.parts).not.toContainEqual({ t: 'local', key: 'pagewatt:jobs' });
  });

  it('survives a corrupted record', () => {
    const s = sample();
    s.local['pagewatt:jobs'] = '{oops';
    expect(jobItems(s).some(i => i.id.startsWith('job:'))).toBe(false);
  });
});

describe('deleting a selection', () => {
  it('plans parts without duplicates, totals the sizes', () => {
    const all = items(sample());
    const p = plan(all, ['model:Xenova/all-MiniLM-L6-v2', 'runtime:@huggingface/transformers@3.8.1', 'nope']);
    expect(p.count).toBe(2);
    expect(p.bytes).toBe(44e6);
    expect(p.approx).toBe(false);
    expect(p.parts.filter(x => x.t === 'cache')).toHaveLength(4);
  });

  it('a whole key or database covers its fields and entries', () => {
    const all = [
      { id: 'a', col: 'jobs' as const, title: '', meta: [], bytes: 1, lastUsed: null, parts: [{ t: 'field' as const, key: 'pagewatt:cached', field: 'x' }, { t: 'idbKey' as const, db: 'd', store: 's', key: 'k' }] },
      { id: 'b', col: 'jobs' as const, title: '', meta: [], bytes: null, lastUsed: null, parts: [{ t: 'local' as const, key: 'pagewatt:cached' }, { t: 'idb' as const, db: 'd' }] }
    ];
    expect(plan(all, ['a', 'b']).parts).toEqual([{ t: 'local', key: 'pagewatt:cached' }, { t: 'idb', db: 'd' }]);
    expect(plan(all, ['a', 'b']).approx).toBe(true);
    expect(plan(all, []).count).toBe(0);
  });

  it('applies: removes exactly the chosen files, fields and keys', async () => {
    const s = sample();
    const local = new Map(Object.entries(s.local));
    const store = { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => void local.set(k, v), removeItem: (k: string) => void local.delete(k) };
    const cache = new Set(s.files.map(f => f.url));
    const idb = new Set(s.idbKeys.map(k => k.key));
    const dbs = new Set(s.dbs);
    const env = {
      local: store,
      caches: { open: async () => ({ delete: async (u: string) => cache.delete(u) }) },
      deleteKeys: async (_db: string, _store: string, keys: string[]) => { for (const k of keys) idb.delete(k); },
      deleteDb: async (db: string) => void dbs.delete(db)
    };
    const all = items(s);
    await apply(plan(all, ['model:mlc-ai/SmolLM2-360M-Instruct-q4f16_1-MLC', 'job:demo|Search index']).parts, env);
    expect(idb.size).toBe(0);
    expect(cache.has(LIB)).toBe(false);
    expect(cache.size).toBe(5);
    expect(JSON.parse(local.get('pagewatt:cached')!)).toEqual(['Xenova/all-MiniLM-L6-v2']);
    expect(Object.keys(JSON.parse(local.get('pagewatt:jobs')!))).toEqual(['demo|Summaries']);
    expect(Object.keys(JSON.parse(local.get('pagewatt:rates')!))).toEqual(['bbb|wasm', 'zzz|webgpu']);
    // Everything: nothing of PageWatt's is left in these stores.
    await apply(plan(items(s), items(s).map(i => i.id)).parts, env);
    expect(cache.size).toBe(0);
    expect(dbs.size).toBe(0);
    expect([...local.keys()]).toEqual([]);
  });

  it('formats sizes', () => {
    expect(mb(null)).toBe('size unknown');
    expect(mb(512)).toBe('1 KB');
    expect(mb(23e6, true)).toBe('about 23 MB');
    expect(mb(1.6e9)).toBe('1.6 GB');
  });
});
