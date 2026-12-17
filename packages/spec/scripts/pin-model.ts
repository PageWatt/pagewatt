// Pins the model in one or more job spec files: fills model.revision (if empty) and model.sha256.
// Usage: pnpm pin-model packages/spec/examples/embed-minilm.job.json [...more]
// Large files are not downloaded: Hugging Face reports their sha256 (Git LFS). Small files are hashed here.

import { readFile, writeFile } from 'node:fs/promises';
import { filesToPin, manifestText, sha256Hex } from '../src/pin.ts';
import { RECIPES, type DType, type RecipeName } from '../src/index.ts';

const HF = 'https://huggingface.co';

async function getJson(url: string, init?: RequestInit): Promise<any> {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(`${r.status} ${r.statusText} for ${url}`);
  return r.json();
}

async function pin(file: string) {
  const job = JSON.parse(await readFile(file, 'utf8'));
  const recipe = job.recipe as RecipeName;
  if (!(recipe in RECIPES)) throw new Error(`${file}: unknown recipe ${recipe}`);
  const id: string = job.model.id;
  const wanted = /^[0-9a-f]{40}$/.test(job.model.revision ?? '') ? job.model.revision : 'main';

  const info = await getJson(`${HF}/api/models/${id}/revision/${wanted}`);
  const revision: string = info.sha;
  const repoFiles: string[] = info.siblings.map((s: { rfilename: string }) => s.rfilename);
  const paths = filesToPin(recipe, Object.values(job.model.dtype) as DType[], repoFiles);

  const body = new URLSearchParams({ expand: 'true' });
  for (const p of paths) body.append('paths', p);
  const meta: any[] = await getJson(`${HF}/api/models/${id}/paths-info/${revision}`, { method: 'POST', body });

  const entries: Array<{ path: string; sha256: string; size: number }> = [];
  for (const p of paths) {
    const m = meta.find(x => x.path === p);
    if (!m) throw new Error(`${id}: no info for ${p}`);
    if (m.lfs?.oid) entries.push({ path: p, sha256: m.lfs.oid, size: m.lfs.size });
    else {
      const r = await fetch(`${HF}/${id}/resolve/${revision}/${p}`);
      if (!r.ok) throw new Error(`${r.status} downloading ${p}`);
      const buf = await r.arrayBuffer();
      entries.push({ path: p, sha256: await sha256Hex(buf), size: buf.byteLength });
    }
  }

  job.model.revision = revision;
  job.model.sha256 = await sha256Hex(manifestText(entries));
  await writeFile(file, JSON.stringify(job, null, 2) + '\n');

  const mb = (n: number) => (n / 1e6).toFixed(1).padStart(8) + ' MB';
  console.log(`\n${file}\n  ${id} @ ${revision.slice(0, 10)}  sha256 ${job.model.sha256.slice(0, 16)}…`);
  for (const e of entries) console.log(`  ${mb(e.size)}  ${e.path}`);
  for (const [backend, d] of Object.entries(job.model.dtype)) {
    const own = new Set(filesToPin(recipe, [d as DType], repoFiles));
    const total = entries.filter(e => own.has(e.path)).reduce((s, e) => s + e.size, 0);
    console.log(`  download on ${backend}: ${mb(total).trim()}`);
  }
}

const files = process.argv.slice(2);
if (!files.length) { console.error('Usage: pin-model <job.json> [...]'); process.exit(1); }
for (const f of files) await pin(f);
