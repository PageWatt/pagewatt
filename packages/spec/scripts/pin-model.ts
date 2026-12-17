// Pins the model in one or more job spec files: fills model.revision (if empty), model.files and
// model.sha256. Usage: pnpm pin-model packages/spec/examples/<job>.job.json [...more]
// Large files are not downloaded: Hugging Face reports their sha256 (Git LFS). Small files are hashed here.

import { readFile, writeFile } from 'node:fs/promises';
import { dtypeOfFile, filesToPin, manifestText, sha256Hex } from '../src/pin.ts';
import type { DType } from '../src/index.ts';

const HF = 'https://huggingface.co';

async function getJson(url: string, init?: RequestInit): Promise<any> {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(`${r.status} ${r.statusText} for ${url}`);
  return r.json();
}

async function pin(file: string) {
  const job = JSON.parse(await readFile(file, 'utf8'));
  const id: string = job.model.id;
  const wanted = /^[0-9a-f]{40}$/.test(job.model.revision ?? '') ? job.model.revision : 'main';

  const info = await getJson(`${HF}/api/models/${id}/revision/${wanted}`);
  const revision: string = info.sha;
  const repoFiles: string[] = info.siblings.map((s: { rfilename: string }) => s.rfilename);
  const paths = filesToPin(Object.values(job.model.dtype) as DType[], repoFiles);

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
  job.model.files = Object.fromEntries(entries.map(e => [e.path, e.sha256]));
  job.model.sha256 = await sha256Hex(manifestText(entries));
  // Keep a stable key order: files before sha256 and dtype.
  const { id: mid, source, revision: rev, files, sha256, dtype } = job.model;
  job.model = { id: mid, source, revision: rev, files, sha256, dtype };
  await writeFile(file, JSON.stringify(job, null, 2) + '\n');

  const mb = (n: number) => (n / 1e6).toFixed(1) + ' MB';
  console.log(`${file}\n  ${id} @ ${revision.slice(0, 10)}  sha256 ${job.model.sha256.slice(0, 16)}…  ${entries.length} files`);
  for (const [backend, d] of Object.entries(job.model.dtype)) {
    // Upper bound: every graph of that precision (the runtime may load only some of them).
    const names = new Set(typeof d === 'string' ? [d] : Object.values(d as Record<string, string>));
    const total = entries.filter(e => { const t = dtypeOfFile(e.path); return t === null || names.has(t); }).reduce((s, e) => s + e.size, 0);
    console.log(`  ${backend}: up to ${mb(total)}`);
  }
}

const files = process.argv.slice(2);
if (!files.length) { console.error('Usage: pin-model <job.json> [...]'); process.exit(1); }
for (const f of files) await pin(f);
