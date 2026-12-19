// Prompt job composer (SPEC §5.2), shared by a site's Workload card and the buyer console.
//
// "Describe what you want" → an editable draft (rules in @pagewatt/spec, no model, no outside API),
// or start from a built-in template or one of the organization's saved recipes. Preview runs the real
// job on up to 3 public pages in this browser, with the same sandbox and model readers use, so what
// you see is what the job will produce. Nothing is sent to anyone else during a preview.

import { dialog } from './org.ts';
import {
  GENERATE_MODELS, baseWithModel, proposeDraft, specFromDraft, type GenerateModelName, type JobSpec, type PromptDraft, type Resolved
} from '@pagewatt/spec';
import { pickerHtml, wirePicker } from './model-picker.ts';

export interface ComposerUi {
  api: <T = any>(method: string, path: string, body?: unknown) => Promise<T>;
  esc: (s: unknown) => string;
}

export interface Composer {
  /** The current draft, read from the form. */
  draft(): PromptDraft;
  /** A full job spec for a source, or the validation errors. */
  spec(source: JobSpec['source']): { spec: JobSpec; errors: string[] };
}

export function composerHtml(esc: ComposerUi['esc'], p: string, opts: { canSave: boolean; watch?: boolean; market?: boolean }) {
  return `
  <div class="composer" id="${p}">
    <label class="block"><b>Describe what you want</b> <span class="small muted">plain language, e.g. "rate how beginner-friendly each article is 1-5 and say why"</span>
      <div class="row"><input type="text" name="describe" maxlength="2000" style="flex:1"><button type="button" data-act="propose">Propose a job</button></div></label>
    <div class="row"><label>Or start from <select name="start"><option value="">—</option></select></label></div>
    <label class="block">Instruction (prompt template; slots <code>{text}</code>, <code>{title}</code>, <code>{url}</code>)
      <textarea name="prompt" rows="4" class="mono" maxlength="2000"></textarea></label>
    <div class="row">
      <label>Output <select name="output"><option value="text">Text</option><option value="label">One label from a list</option><option value="json">JSON fields</option></select></label>
      <label>Max tokens <input type="number" name="max" min="1" max="512" value="160" style="width:6em"></label>
      <label>Model <select name="model">${Object.entries(GENERATE_MODELS).map(([k, m]) => `<option value="${esc(k)}">${esc(m.label)}</option>`).join('')}<option value="hf">Any Hugging Face model…</option></select></label>
    </div>
    <details data-show-model="hf"><summary><b>Any Hugging Face model</b> <span class="small muted" data-out="picked">none picked yet</span></summary>
      ${pickerHtml(p + '-models')}</details>
    <label class="block" data-show="label">Labels (comma separated) <input type="text" name="labels"></label>
    <label class="block" data-show="json">JSON schema (flat object: strings, numbers, booleans, enums, lists) <textarea name="schema" rows="3" class="mono"></textarea></label>
    ${opts.watch ? `<label><input type="checkbox" name="watch"> Keep it running: check the sitemap again every <input type="number" name="hours" min="6" max="720" value="24" style="width:5em"> hours and process new or changed pages</label>` : ''}
    <details><summary>Preview on up to 3 pages, in this browser</summary>
      <p class="small muted">Runs the job here with the job's main model, in the same sandbox readers use. Built-in models run on WebLLM:
      Qwen2.5 0.5B is a 290 MB download (about 14 tokens/s on an integrated laptop GPU), Qwen2.5 1.5B is 880 MB (about 7 tokens/s);
      downloaded once, then cached. With the default model, readers' devices that fit the 1.5B model run that one instead.
      Needs WebGPU with 16-bit math (Chrome or Edge). Public pages only.</p>
      <textarea name="sample" rows="3" class="mono" placeholder="https://example.org/a-public-page"></textarea>
      <button type="button" data-act="preview">Run preview</button>
      <div data-out="preview"></div>
    </details>
    ${opts.canSave ? '<button type="button" data-act="save">Save as a recipe</button>' : ''}
    <div data-out="msg"></div>
    <p class="small muted">Small models make mistakes: check samples before relying on results. Prompts and results are public data:
    never put private information in a prompt. Labels and JSON are checked strictly; answers that don't fit are retried, never stored.</p>
  </div>`;
}

export async function wireComposer(ui: ComposerUi, p: string, opts: { market?: boolean } = {}): Promise<Composer> {
  const { api, esc } = ui;
  const root = document.getElementById(p)!;
  const el = <T extends Element = HTMLInputElement>(n: string) => root.querySelector(`[name="${n}"]`) as unknown as T;
  const out = (k: string, html: string) => { root.querySelector(`[data-out="${k}"]`)!.innerHTML = html; };

  const [{ templates, bases }, recipes] = await Promise.all([
    api<{ templates: Array<{ id: string; label: string; draft: PromptDraft }>; bases: Record<GenerateModelName, JobSpec> }>('GET', '/prompts'),
    api<{ recipes: Array<{ id: string; name: string; draft: PromptDraft }> }>('GET', '/me/recipes').catch(() => ({ recipes: [] }))
  ]);
  const starts = new Map<string, PromptDraft>();
  const sel = el<HTMLSelectElement>('start');
  sel.innerHTML += `<optgroup label="Built-in">${templates.map(t => { starts.set('t:' + t.id, t.draft); return `<option value="t:${esc(t.id)}">${esc(t.label)}</option>`; }).join('')}</optgroup>`
    + (recipes.recipes.length ? `<optgroup label="Your recipes">${recipes.recipes.map(r => { starts.set('r:' + r.id, r.draft); return `<option value="r:${esc(r.id)}">${esc(r.name)}</option>`; }).join('')}</optgroup>` : '');

  let name = 'prompt-job', chunkChars: number | undefined;
  const fill = (d: PromptDraft) => {
    name = d.name; chunkChars = d.chunkChars;
    el<HTMLTextAreaElement>('prompt').value = d.prompt;
    el<HTMLSelectElement>('output').value = d.output;
    el('max').value = String(d.maxNewTokens ?? (d.output === 'label' ? 12 : d.output === 'json' ? 200 : 160));
    el('labels').value = (d.labels ?? []).join(', ');
    el<HTMLTextAreaElement>('schema').value = d.schema ? JSON.stringify(JSON.parse(d.schema), null, 1) : '';
    if (d.model && d.model in GENERATE_MODELS) el<HTMLSelectElement>('model').value = d.model;
    else if (d.hfModel) {
      el<HTMLSelectElement>('model').value = 'hf';
      // A saved recipe with its own model: pin it again (the platform re-reads Hugging Face).
      void api<Resolved>('POST', '/models/resolve', d.hfModel).then(r => { picked = r; out('picked', `${esc(r.model.id)} · ${esc(r.variant.label)}`); }).catch(() => {});
    }
    show(); showModel();
  };
  const show = () => root.querySelectorAll<HTMLElement>('[data-show]').forEach(x => { x.style.display = x.dataset.show === el<HTMLSelectElement>('output').value ? '' : 'none'; });
  el<HTMLSelectElement>('output').onchange = show;
  // Any Hugging Face chat model: picked here, pinned by the platform.
  let picked: Resolved | null = null;
  const pickBox = root.querySelector<HTMLDetailsElement>('[data-show-model]')!;
  const showModel = () => { pickBox.style.display = el<HTMLSelectElement>('model').value === 'hf' ? '' : 'none'; if (pickBox.style.display === '') pickBox.open = !picked; };
  el<HTMLSelectElement>('model').onchange = showModel; showModel();
  wirePicker(ui, p + '-models', { chatOnly: true, market: opts.market, onPick: r => {
    picked = r;
    out('picked', `${esc(r.model.id)} · ${esc(r.variant.label)} · ${esc(r.variant.reachLabel)}`);
  } });
  sel.onchange = () => { const d = starts.get(sel.value); if (d) fill(d); };
  fill(templates[0]!.draft);

  const draft = (): PromptDraft => {
    const output = el<HTMLSelectElement>('output').value as PromptDraft['output'];
    let schema: string | undefined;
    if (output === 'json') { try { schema = JSON.stringify(JSON.parse(el<HTMLTextAreaElement>('schema').value)); } catch { schema = el<HTMLTextAreaElement>('schema').value; } }
    return {
      name, prompt: el<HTMLTextAreaElement>('prompt').value, output, schema, chunkChars,
      labels: output === 'label' ? el('labels').value.split(',').map(s => s.trim()).filter(Boolean) : undefined,
      maxNewTokens: Number(el('max').value) || undefined,
      ...(el<HTMLSelectElement>('model').value === 'hf'
        ? { hfModel: picked ? { id: picked.model.id, revision: picked.model.revision, variant: picked.variant.key } : undefined }
        : { model: el<HTMLSelectElement>('model').value as GenerateModelName })
    };
  };

  root.addEventListener('click', async e => {
    const act = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-act]')?.dataset.act;
    if (act === 'propose') {
      const d = el('describe').value.trim();
      if (d) { fill(proposeDraft(d)); out('msg', '<div class="notice small">A proposal is shown below. Check the instruction and the output before running the preview.</div>'); }
    }
    if (act === 'save') {
      const v = await dialog({ title: 'Save as a recipe', confirm: 'Save', esc, body: `
        <p>Your organization's members can start new jobs from it (Or start from, Your recipes).</p>
        <label class="field">Name<input name="name" required maxlength="60" value="${esc(name)}"></label>` });
      const n = v?.name?.trim();
      if (!n) return;
      try { await api('POST', '/me/recipes', { draft: { ...draft(), name: n } }); out('msg', '<div class="notice small">Saved to your organization\'s recipes.</div>'); }
      catch (x) { out('msg', `<div class="error">${esc((x as Error).message)}</div>`); }
    }
    if (act === 'preview') {
      const base = baseFor();
      const urls = el<HTMLTextAreaElement>('sample').value.split(/\s+/).filter(Boolean).slice(0, 3);
      if (!base || !urls.length) return out('preview', '<div class="error">Give 1 to 3 public page URLs.</div>');
      const { spec, errors } = specFromDraft(base, draft(), { type: 'urls', urls });
      if (errors.length) return out('preview', `<div class="error">${errors.map(esc).join('<br>')}</div>`);
      try { out('preview', `<div class="small muted">Working…</div>`); out('preview', await preview(api, esc, spec, urls, m => out('preview', `<div class="small muted">${esc(m)}</div>`))); }
      catch (x) { out('preview', `<div class="error">${esc((x as Error).message)}</div>`); }
    }
  });

  return { draft, spec: source => specFromDraft(baseFor(), draft(), source) };

  /** The pinned base spec: a built-in model, or the picked Hugging Face model on its runtime. */
  function baseFor(): JobSpec {
    const d = draft();
    if (el<HTMLSelectElement>('model').value === 'hf') {
      if (!picked) throw new Error('Pick a Hugging Face model first (or choose a built-in model).');
      return baseWithModel(bases['qwen2.5-0.5b'], picked);
    }
    return bases[d.model ?? 'qwen2.5-0.5b'] ?? bases['qwen2.5-0.5b'];
  }
}

/** Runs the job on sample pages in this browser's own sandbox (lazy: the sandbox code loads only here). */
async function preview(api: ComposerUi['api'], esc: ComposerUi['esc'], spec: JobSpec, urls: string[], status: (m: string) => void): Promise<string> {
  if (!(navigator as Navigator & { gpu?: unknown }).gpu) throw new Error('This browser has no WebGPU: use a recent Chrome or Edge.');
  const { pages } = await api<{ pages: Array<{ url: string; title?: string; input?: string; error?: string }> }>('POST', '/me/recipes/sample', { urls });
  const { Sandbox } = await import('@pagewatt/runner/sandbox');
  const sandbox = new Sandbox();
  sandbox.onProgress = (l, t) => status(`Downloading the model: ${Math.round(l / 1e6)} of ${Math.round(t / 1e6)} MB (once, then cached)`);
  try {
    status('Loading the model…');
    await sandbox.load(spec, 'webgpu');
    const rows: string[] = [];
    for (const p of pages) {
      if (!p.input) { rows.push(`<tr><td>${esc(p.url)}</td><td class="error">${esc(p.error)}</td><td></td></tr>`); continue; }
      status(`Running on ${p.url}…`);
      const { outcomes, busySeconds } = await sandbox.run([p.input]);
      const o = outcomes[0]!;
      rows.push(`<tr><td>${esc(p.title || p.url)}</td><td><pre class="mono small">${esc('output' in o ? (typeof o.output === 'string' ? o.output : JSON.stringify(o.output, null, 1)) : 'failed: ' + o.error)}</pre></td><td>${busySeconds.toFixed(1)} s</td></tr>`);
    }
    return `<table><tr><th>Page</th><th>Result</th><th>Time</th></tr>${rows.join('')}</table>`;
  } finally { sandbox.kill('preview done'); }
}
