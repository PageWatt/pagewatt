// Prompt jobs (SPEC.md §5.2): templates, the "describe what you want" builder, and saved recipes.
//
//   GET    /v1/prompts                 built-in templates, models and their pinned base specs (public)
//   POST   /v1/prompts/propose {description}   an editable draft from plain language (rules, no model; public)
//   GET    /v1/me/recipes              the organization's saved recipes                 org.view
//   POST   /v1/me/recipes {draft}      save one (validated)                             jobs.manage
//   DELETE /v1/me/recipes/:id          delete one                                        jobs.manage
//   POST   /v1/me/recipes/sample {urls}  the extracted text of up to 3 public pages, for a preview that runs
//                                      in the member's own browser                      org.view
// Site jobs from a draft: POST /v1/sites/:site/jobs/prompt (index.ts).

import {
  DEFAULT_GENERATE_MODEL, GENERATE_MODELS, MODEL_ID_RE, PROMPT_TEMPLATES, baseWithModel, proposeDraft, specFromDraft,
  type GenerateModelName, type JobSpec, type PromptDraft
} from '@pagewatt/spec';
import qwen from '../../../packages/spec/examples/generate-qwen2.5-0.5b.job.json';
import qwenLarge from '../../../packages/spec/examples/generate-qwen2.5-1.5b.job.json';
import { d1 } from './db.ts';
import { resolvePick } from './models.ts';
import { fetchPage, type FetchPage } from './buyers.ts';
import { extractPage } from './extract.ts';
import { encodeGenerateInput, isPublicUrl } from '@pagewatt/spec';
import { body, fail, json, type Env } from './http.ts';
import { can, denied } from './iam.ts';
import { audit } from './org-routes.ts';
import type { Me } from './owners.ts';

/** Pinned base spec per model name (WebLLM; the default carries the 1.5B model as its ladder's upper rung). */
export const GENERATE_BASES: Record<GenerateModelName, JobSpec> = {
  'qwen2.5-0.5b': qwen as unknown as JobSpec,
  'qwen2.5-1.5b': qwenLarge as unknown as JobSpec
};

/** Saved recipes per organization: enough for real use, small enough for the free plan. */
export const MAX_RECIPES = 100;

/** Reads a draft from untrusted JSON (shape only; specFromDraft validates the rest). */
export function readDraft(x: unknown): PromptDraft | null {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const d = x as Record<string, unknown>;
  if (typeof d.prompt !== 'string' || !['text', 'label', 'json'].includes(String(d.output))) return null;
  const model = typeof d.model === 'string' && d.model in GENERATE_MODELS ? d.model as GenerateModelName : DEFAULT_GENERATE_MODEL;
  return {
    name: typeof d.name === 'string' ? d.name.slice(0, 60) : 'prompt-job',
    prompt: d.prompt, output: d.output as PromptDraft['output'], model,
    system: typeof d.system === 'string' ? d.system : undefined,
    labels: Array.isArray(d.labels) ? d.labels.map(String) : undefined,
    schema: typeof d.schema === 'string' ? d.schema : d.schema && typeof d.schema === 'object' ? JSON.stringify(d.schema) : undefined,
    maxNewTokens: typeof d.maxNewTokens === 'number' ? d.maxNewTokens : undefined,
    chunkChars: typeof d.chunkChars === 'number' ? d.chunkChars : undefined,
    hfModel: readPick(d.hfModel)
  };
}

function readPick(x: unknown): PromptDraft['hfModel'] {
  if (!x || typeof x !== 'object') return undefined;
  const p = x as Record<string, unknown>;
  if (typeof p.id !== 'string' || !MODEL_ID_RE.test(p.id)) return undefined;
  return { id: p.id, variant: typeof p.variant === 'string' ? p.variant.slice(0, 200) : undefined, revision: typeof p.revision === 'string' ? p.revision.slice(0, 64) : undefined };
}

/** Like promptSpec, but a draft with a Hugging Face model pick is resolved and pinned here (never trusted from the client). */
export async function promptSpecAsync(d: PromptDraft, source: JobSpec['source'], f?: (url: string, init?: RequestInit) => Promise<Response>): Promise<{ spec: JobSpec; errors: string[] }> {
  if (!d.hfModel) return promptSpec(d, source);
  let r;
  try { r = await resolvePick(d.hfModel, f); } catch (e) { return { spec: promptSpec(d, source).spec, errors: [String((e as Error).message)] }; }
  if (r.variant.format === 'onnx' && r.task !== 'text-generation') return { spec: promptSpec(d, source).spec, errors: [`${d.hfModel.id} is a "${r.task}" model, not a chat model`] };
  return specFromDraft(baseWithModel(GENERATE_BASES[DEFAULT_GENERATE_MODEL], r), d, source);
}

/** A generate job spec from a draft, for a source. */
export function promptSpec(d: PromptDraft, source: JobSpec['source']) {
  return specFromDraft(GENERATE_BASES[d.model ?? DEFAULT_GENERATE_MODEL], d, source);
}

const EXAMPLE_SOURCE = { type: 'sitemap', url: 'https://example.org/sitemap.xml', extract: 'main-text' } as const;

export async function promptRoutes(req: Request, parts: string[]): Promise<Response> {
  const what = parts[2];
  if (!what && req.method === 'GET')
    return json({ templates: PROMPT_TEMPLATES, models: GENERATE_MODELS, defaultModel: DEFAULT_GENERATE_MODEL, bases: GENERATE_BASES }, 200, { 'cache-control': 'public, max-age=300' });
  if (what === 'propose' && req.method === 'POST') {
    const r = await body<{ description?: string }>(req);
    const text = typeof r?.description === 'string' ? r.description.trim() : '';
    if (!text || text.length > 2000) return fail(400, 'description: 1 to 2000 characters');
    const draft = proposeDraft(text);
    return json({ draft, errors: promptSpec(draft, EXAMPLE_SOURCE).errors });
  }
  return fail(404, 'not found');
}

/** Most sample pages one preview reads, and characters of text kept per page. */
export const SAMPLE_PAGES = 3;
const SAMPLE_CHARS = 8000;

export async function recipeRoutes(req: Request, env: Env, me: Me, parts: string[], fetchText: FetchPage = fetchPage): Promise<Response> {
  if (parts[3] === 'sample' && req.method === 'POST') {
    if (!can(me, 'org.view')) return fail(403, denied('org.view'));
    const urls = (await body<{ urls?: unknown }>(req))?.urls;
    if (!Array.isArray(urls) || urls.length === 0 || urls.length > SAMPLE_PAGES || !urls.every(isPublicUrl)) return fail(400, `urls: 1 to ${SAMPLE_PAGES} public https URLs`);
    const pages = await Promise.all((urls as string[]).map(async url => {
      const r = await fetchText(url);
      if (!r || r.status !== 200 || !r.text) return { url, error: `could not read (${r?.status ?? 'network error'})` };
      const p = extractPage(r.text);
      const text = p.paragraphs.join('\n\n').slice(0, SAMPLE_CHARS);
      return { url, title: p.title, input: encodeGenerateInput({ text, title: p.title, url }) };
    }));
    return json({ pages });
  }
  if (!env.DB) return fail(501, 'Accounts are not enabled on this platform.');
  const db = d1(env.DB);
  const id = parts[3];
  if (!id && req.method === 'GET') {
    if (!can(me, 'org.view')) return fail(403, denied('org.view'));
    const rows = await db.all<{ id: string; name: string; draft: string; created: number }>('SELECT id, name, draft, created FROM recipes WHERE org = ? ORDER BY created DESC', me.org);
    return json({ recipes: rows.map(r => ({ id: r.id, name: r.name, created: r.created, draft: JSON.parse(r.draft) })) });
  }
  if (!can(me, 'jobs.manage')) return fail(403, denied('jobs.manage'));
  if (!id && req.method === 'POST') {
    const draft = readDraft((await body<{ draft?: unknown }>(req))?.draft);
    if (!draft) return fail(400, 'draft: {name, prompt, output: text|label|json, labels?, schema?, maxNewTokens?, model?}');
    const { errors } = promptSpec(draft, EXAMPLE_SOURCE);
    if (errors.length) return json({ errors }, 422);
    const n = (await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM recipes WHERE org = ?', me.org))?.n ?? 0;
    if (n >= MAX_RECIPES) return fail(409, `At most ${MAX_RECIPES} saved recipes per organization: delete one first.`);
    const rid = crypto.randomUUID();
    await db.run('INSERT INTO recipes (id, org, name, draft, created, created_by) VALUES (?, ?, ?, ?, ?, ?)', rid, me.org, draft.name, JSON.stringify(draft), Date.now(), me.id);
    await audit(env, req, me, 'recipe.save', rid, draft.name);
    return json({ id: rid }, 201);
  }
  if (id && req.method === 'DELETE') {
    const row = await db.first<{ name: string }>('SELECT name FROM recipes WHERE id = ? AND org = ?', id, me.org);
    if (!row) return fail(404, 'recipe not found');
    await db.run('DELETE FROM recipes WHERE id = ? AND org = ?', id, me.org);
    await audit(env, req, me, 'recipe.delete', id, row.name);
    return json({ ok: true });
  }
  return fail(404, 'not found');
}
