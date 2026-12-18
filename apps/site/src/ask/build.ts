// AskBot, build side (Node only, called from vite.config.ts): turns the built pages and SPEC.md
// into dist/ask/index.json, the passages plus their MiniLM vectors.
//
// The vectors are computed here with the same pinned model the browser uses for the question
// (packages/spec/examples/embed-minilm.job.json, 8-bit build, as the browser's CPU path runs it). Each
// model file is downloaded from its pinned revision and checked against its sha256 before use, like in
// the sandbox. Vectors are cached by passage text in node_modules/.cache, so a rebuild only embeds what
// changed. If the model can't be loaded (offline build, ASK_EMBED=0), the index ships without vectors
// for those passages and the browser ranks them by words only.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { markdownPassages, pagePassages, type Passage } from './chunk.ts';
import { quantize, toBase64, type AskIndex } from './retrieve.ts';

interface EmbedJob {
  model: { id: string; revision: string; sha256: string; files: Record<string, string>; dtype: { wasm: string } };
}

/** Top-level SPEC.md sections left out: 1 (positioning against others), 9 (admin console), 13 (roadmap), 15 (open questions). */
export const SPEC_SKIP = ['1', '9', '13', '15'];
// The repository is private until launch: SPEC passages cite the public job-spec docs page instead of GitHub.
export const SPEC_URL = '/docs/job-spec/';

/** Passages of every built page (fileName → html) and of SPEC.md. */
export function collectPassages(pages: Record<string, string>, specMd: string | null): Passage[] {
  const out: Passage[] = [];
  for (const [file, html] of Object.entries(pages).sort(([a], [b]) => a.localeCompare(b))) {
    const url = '/' + file.replace(/index\.html$/, '').replace(/\.html$/, '/');
    if (url === '/404/' || url === '/ask/') continue;
    out.push(...pagePassages(html, url === '//' ? '/' : url));
  }
  if (specMd) out.push(...markdownPassages(specMd, 'Specification (SPEC.md)', SPEC_URL, SPEC_SKIP));
  return out;
}

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

/** The job's model files, downloaded from the pinned revision into `dir` and checked. */
async function pinnedModel(job: EmbedJob, dir: string, log: (s: string) => void): Promise<void> {
  const wanted = Object.keys(job.model.files).filter(f => !f.startsWith('onnx/') || f === 'onnx/model_quantized.onnx');
  for (const f of wanted) {
    const path = join(dir, job.model.id, f);
    if (existsSync(path) && sha256(readFileSync(path)) === job.model.files[f]) continue;
    log(`ask index: downloading ${job.model.id}/${f}`);
    const r = await fetch(`https://huggingface.co/${job.model.id}/resolve/${job.model.revision}/${f}`);
    if (!r.ok) throw new Error(`download failed (${r.status}) for ${f}`);
    const buf = new Uint8Array(await r.arrayBuffer());
    if (sha256(buf) !== job.model.files[f]) throw new Error(`hash mismatch for ${job.model.id}/${f}: refusing it`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, buf);
  }
}

/** Embeds the passages not in the cache. Returns vectors by passage-text key; missing ones on failure. */
async function embed(texts: string[], job: EmbedJob, cacheDir: string, log: (s: string) => void): Promise<Map<string, number[]>> {
  const cacheFile = join(cacheDir, `vectors-${job.model.sha256.slice(0, 16)}.json`);
  const cache = new Map<string, number[]>(existsSync(cacheFile) ? Object.entries(JSON.parse(readFileSync(cacheFile, 'utf8')) as Record<string, number[]>) : []);
  const todo = [...new Set(texts)].filter(t => !cache.has(sha256(t)));
  if (!todo.length || process.env.ASK_EMBED === '0') return cache;
  try {
    const modelDir = join(cacheDir, 'models');
    await pinnedModel(job, modelDir, log);
    const tf = await import('@huggingface/transformers');
    tf.env.allowRemoteModels = false;
    tf.env.allowLocalModels = true;
    tf.env.localModelPath = modelDir + '/';
    const extractor = await tf.pipeline('feature-extraction', job.model.id, { dtype: job.model.dtype.wasm as 'q8', device: 'cpu' });
    log(`ask index: embedding ${todo.length} passages`);
    for (let i = 0; i < todo.length; i += 32) {
      const batch = todo.slice(i, i + 32);
      const t = await extractor(batch, { pooling: 'mean', normalize: true });
      (t.tolist() as number[][]).forEach((v, j) => cache.set(sha256(batch[j]!), v.map(x => Math.round(x * 1e5) / 1e5)));
    }
    await extractor.dispose();
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cacheFile, JSON.stringify(Object.fromEntries(cache)));
  } catch (e) {
    log(`ask index: no vectors for ${todo.length} passages (${(e as Error).message}); they are ranked by words only`);
  }
  return cache;
}

/** The text a passage is embedded from: its page and section name help the match. */
export const embedText = (p: Passage) => `${p.title}${p.section ? ` — ${p.section}` : ''}\n${p.text}`;

export async function buildAskIndex(passages: Passage[], job: EmbedJob, cacheDir: string, log: (s: string) => void): Promise<AskIndex> {
  const texts = passages.map(embedText);
  const vectors = await embed(texts, job, cacheDir, log);
  const index: AskIndex = { v: 1, model: job.model.sha256, dims: 0, passages, vectors: [], scales: [] };
  for (const t of texts) {
    const v = vectors.get(sha256(t));
    if (!v) { index.vectors.push(''); index.scales.push(0); continue; }
    const { q, scale } = quantize(v);
    index.dims = v.length;
    index.vectors.push(toBase64(new Uint8Array(q.buffer)));
    index.scales.push(Number(scale.toPrecision(6)));
  }
  if (!index.dims) index.model = '';
  return index;
}
