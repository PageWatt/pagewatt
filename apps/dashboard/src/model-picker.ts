// Model picker (SPEC.md §5.1): any public Hugging Face model an approved runtime can run.
//
// Search and details come straight from Hugging Face's public API, in this browser (nothing goes through
// PageWatt while you browse). Picking a variant asks the platform to resolve and pin it: the platform
// re-reads Hugging Face itself and never trusts what the browser saw.

import {
  fetchModel, LICENSE_NOTE, searchUrl, summarize, type ModelFormat, type ModelSummary, type Resolved
} from '@pagewatt/spec';

export interface PickerUi {
  api: <T = any>(method: string, path: string, body?: unknown) => Promise<T>;
  esc: (s: unknown) => string;
}

export interface PickerOptions {
  /** Only text-generation models (prompt jobs): ONNX text-generation, GGUF and MLC. */
  chatOnly?: boolean;
  /** Only this task (e.g. a preset's task); GGUF and MLC are text-generation. */
  task?: string;
  /** Work for the market: non-commercial licenses are flagged as refused. */
  market?: boolean;
  onPick(r: Resolved): void;
}

const mb = (n: number | undefined) => (n === undefined ? '—' : n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${Math.round(n / 1e6)} MB`);

export function pickerHtml(p: string) {
  return `
  <div class="model-picker" id="${p}">
    <div class="row">
      <label>Format <select name="mp-format">
        <option value="onnx">ONNX (transformers.js: GPU or CPU, every task)</option>
        <option value="gguf">GGUF (llama.cpp: GPU or CPU, text generation)</option>
        <option value="mlc">MLC (WebLLM: GPU, text generation)</option>
      </select></label>
      <input type="search" name="mp-q" placeholder="Search Hugging Face, e.g. qwen, whisper, llama" style="flex:1">
      <button type="button" data-mp="search">Search</button>
    </div>
    <div class="row"><input type="text" name="mp-id" placeholder="or paste a model id: owner/name" style="flex:1"><button type="button" data-mp="open">Open</button></div>
    <div data-mp-out="list"></div>
    <div data-mp-out="detail"></div>
    <p class="small muted">Who can run it: <b>any visitor</b> up to 320 MB; <b>visitors who allow a bigger download</b> up to 1 GB;
    <b>overnight and fleet only</b> up to 5 GB (7–8B models in 4-bit); bigger is refused. Models are data: no review needed,
    but repos that need their own code (trust_remote_code), gated and private repos are refused.</p>
  </div>`;
}

export function wirePicker(ui: PickerUi, p: string, opts: PickerOptions) {
  const { api, esc } = ui;
  const root = document.getElementById(p)!;
  const el = <T extends Element = HTMLInputElement>(n: string) => root.querySelector(`[name="${n}"]`) as unknown as T;
  const out = (k: string, html: string) => { root.querySelector(`[data-mp-out="${k}"]`)!.innerHTML = html; };
  let current: ModelSummary | null = null;

  async function search() {
    const format = el<HTMLSelectElement>('mp-format').value as ModelFormat;
    out('list', '<div class="small muted">Searching Hugging Face…</div>');
    try {
      const r = await fetch(searchUrl(el('mp-q').value.trim(), format, 25));
      const rows = (await r.json()) as Array<{ id: string; downloads?: number; pipeline_tag?: string; tags?: string[]; gated?: unknown }>;
      const shown = rows.filter(m => !opts.task || format !== 'onnx' || m.pipeline_tag === opts.task)
        .filter(m => !opts.chatOnly || format !== 'onnx' || m.pipeline_tag === 'text-generation');
      out('list', shown.length ? `<table><tr><th>Model</th><th>Task</th><th>License</th><th>Downloads</th><th></th></tr>${shown.map(m => `<tr>
        <td class="mono small">${esc(m.id)}</td><td class="small">${esc(m.pipeline_tag ?? (format === 'onnx' ? '?' : 'text-generation'))}</td>
        <td class="small">${esc(m.tags?.find(t => t.startsWith('license:'))?.slice(8) ?? '?')}${m.gated ? ' · gated' : ''}${m.tags?.includes('custom_code') ? ' · custom code' : ''}</td>
        <td class="small">${(m.downloads ?? 0).toLocaleString('en-US')}</td>
        <td><button type="button" data-mp-open="${esc(m.id)}">Details</button></td></tr>`).join('')}</table>`
        : '<div class="small muted">No model found for this format and task.</div>');
    } catch (e) { out('list', `<div class="error">${esc((e as Error).message)}</div>`); }
  }

  async function open(id: string) {
    out('detail', `<div class="small muted">Reading ${esc(id)} on Hugging Face…</div>`);
    try {
      const { info, tree } = await fetchModel(id, 'main');
      current = summarize(info, tree);
      out('detail', detail(current));
    } catch (e) { out('detail', `<div class="error">${esc((e as Error).message)}</div>`); }
  }

  function detail(s: ModelSummary) {
    if (s.problem) return `<div class="error">${esc(s.id)}: ${esc(s.problem)}</div>`;
    const lic = opts.market && s.licenseClass === 'non-commercial'
      ? `<div class="error">License ${esc(s.license)}: non-commercial, so the platform refuses it for market orders.</div>`
      : `<div class="${s.licenseClass === 'open' ? 'small muted' : 'notice small'}">License <b>${esc(s.license)}</b>: ${esc(LICENSE_NOTE[s.licenseClass])}</div>`;
    const usable = (v: ModelSummary['variants'][number]) => {
      const reasons = [...v.problems];
      if (opts.task && v.format === 'onnx' && s.task !== opts.task) reasons.push(`this is a "${s.task ?? '?'}" model; the job runs "${opts.task}"`);
      if (opts.task && v.format !== 'onnx' && opts.task !== 'text-generation') reasons.push('GGUF and MLC models only do text generation');
      if (opts.chatOnly && v.format === 'onnx' && s.task !== 'text-generation') reasons.push('not a text-generation model');
      return reasons;
    };
    return `<h3 class="mono">${esc(s.id)} <span class="small muted">@ ${esc(s.revision.slice(0, 10))} · ${esc(s.task ?? 'text-generation')}</span></h3>${lic}
      <table><tr><th>Variant</th><th>Download (GPU / CPU)</th><th>Runs on</th><th>Who can run it</th><th></th></tr>
      ${s.variants.map(v => { const r = usable(v); return `<tr><td class="mono small">${esc(v.label)}</td>
        <td class="small">${mb(v.bytes.webgpu)} / ${mb(v.bytes.wasm)}</td><td class="small">${esc(v.devices)}</td><td class="small">${esc(v.reachLabel)}</td>
        <td>${r.length ? `<span class="small muted">${esc(r.join('; '))}</span>` : `<button type="button" data-mp-pick="${esc(v.key)}">Use this</button>`}</td></tr>`; }).join('')}
      </table><div data-mp-out="msg"></div>`;
  }

  root.addEventListener('click', async e => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-mp]')?.dataset.mp;
    if (act === 'search') return void search();
    if (act === 'open') { const id = el('mp-id').value.trim(); if (id) void open(id); return; }
    const id = t.closest<HTMLElement>('[data-mp-open]')?.dataset.mpOpen;
    if (id) return void open(id);
    const key = t.closest<HTMLElement>('[data-mp-pick]')?.dataset.mpPick;
    if (key && current) {
      out('msg', '<div class="small muted">Pinning on the platform (exact commit, every file hashed)…</div>');
      try {
        const r = await api<Resolved>('POST', '/models/resolve', { id: current.id, revision: current.revision, variant: key });
        out('msg', `<div class="notice small">Pinned ${esc(r.model.id)} (${esc(r.variant.label)}, ${Object.keys(r.model.files).length} files, sha256 ${esc(r.model.sha256.slice(0, 12))}…). ${esc(r.variant.reachLabel)}.</div>`);
        opts.onPick(r);
      } catch (x) { out('msg', `<div class="error">${esc((x as Error).message)}</div>`); }
    }
  });
  el('mp-q').addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Enter') { e.preventDefault(); void search(); } });
}
