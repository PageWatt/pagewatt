// Prompt jobs people write themselves (SPEC.md §5.2): a plain-language instruction becomes the
// template of a "generate" job. Built-in templates (summary, FAQ, classify, extract…), a draft format
// shared by the dashboard, the buyer console and the API, and a rule-based job builder that turns
// "Describe what you want" into an editable draft. The builder runs no model and calls no service:
// it only picks an output mode and fills the template; the person reviews and previews before launch.

import type { JobSpec, ParamValue } from './index.ts';
import { validateJob } from './index.ts';
import { GENERATE_DEFAULT_TOKENS, type GenerateMode } from './generate.ts';

/**
 * Models a prompt job may use, by short name (pinned specs in packages/spec/examples). Both run on WebLLM
 * (MLC builds, GPU). The default is a model ladder: Qwen2.5 0.5B on every device that can run a prompt job,
 * Qwen2.5 1.5B on the devices that fit it (bigger download budget, 8 GB class memory). Measured 18 Dec 2026 on
 * an Intel Iris Xe laptop (Chrome): 0.5B about 14 tokens/s, 1.5B about 7 (bench/RESULTS.md).
 */
export const GENERATE_MODELS = {
  'qwen2.5-0.5b': { id: 'mlc-ai/Qwen2.5-0.5B-Instruct-q4f16_1-MLC', label: 'Qwen2.5 0.5B, 1.5B on devices that fit (WebLLM; 290 MB / 880 MB; default)' },
  'qwen2.5-1.5b': { id: 'mlc-ai/Qwen2.5-1.5B-Instruct-q4f16_1-MLC', label: 'Qwen2.5 1.5B only (WebLLM; 880 MB; better answers, fewer devices)' }
} as const;
export type GenerateModelName = keyof typeof GENERATE_MODELS;
export const DEFAULT_GENERATE_MODEL: GenerateModelName = 'qwen2.5-0.5b';

/** Everything a person chooses for a prompt job. A draft is data: no code, ever. */
export interface PromptDraft {
  name: string;
  /** The instruction, with {text} (and optionally {title}, {url}). A plain instruction without {text} gets the page appended. */
  prompt: string;
  system?: string;
  output: GenerateMode;
  labels?: string[];
  /** JSON schema text (subset, see generate.ts). */
  schema?: string;
  maxNewTokens?: number;
  model?: GenerateModelName;
  /**
   * Any Hugging Face chat model instead of a built-in one (SPEC §5.1): MLC (WebLLM), GGUF (wllama) or ONNX
   * (transformers.js; not q4f16, see Q4F16_LLM_PROBLEM). The platform resolves and pins it itself; variant = the picker's key (dtype or GGUF file).
   */
  hfModel?: { id: string; variant?: string; revision?: string };
  /** Characters of page text per task (whole short pages). Default 3000. */
  chunkChars?: number;
}

/** Built-in templates people start from (one click), alongside their organization's saved ones. */
export const PROMPT_TEMPLATES: Array<{ id: string; label: string; draft: PromptDraft }> = [
  { id: 'summary', label: 'Summary (2 sentences)', draft: { name: 'summaries', output: 'text', maxNewTokens: 120,
    prompt: 'Summarize this web page in two plain sentences.\n\nTitle: {title}\n\n{text}' } },
  { id: 'meta-description', label: 'Meta description (SEO, under 160 characters)', draft: { name: 'meta-descriptions', output: 'json', maxNewTokens: 100,
    prompt: 'Write a meta description for this web page: one sentence, under 160 characters, no quotes.\n\nTitle: {title}\n\n{text}',
    schema: JSON.stringify({ type: 'object', properties: { meta_description: { type: 'string', maxLength: 200 } }, required: ['meta_description'] }) } },
  { id: 'faq', label: 'FAQ (3 questions and answers)', draft: { name: 'faq', output: 'json', maxNewTokens: 300,
    prompt: 'Write three questions a reader might ask about this page, each answered from the page only.\n\nTitle: {title}\n\n{text}',
    schema: JSON.stringify({ type: 'object', properties: { questions: { type: 'array', items: { type: 'string' }, maxItems: 3 }, answers: { type: 'array', items: { type: 'string' }, maxItems: 3 } }, required: ['questions', 'answers'] }) } },
  { id: 'classify', label: 'Classify into your labels', draft: { name: 'topics', output: 'label', maxNewTokens: 8,
    prompt: 'Which topic best describes this page?\n\nTitle: {title}\n\n{text}', labels: ['news', 'guide', 'opinion', 'product', 'other'] } },
  { id: 'tags', label: 'Tags (up to 5 keywords)', draft: { name: 'tags', output: 'json', maxNewTokens: 60,
    prompt: 'List up to five short keywords for this page.\n\nTitle: {title}\n\n{text}',
    schema: JSON.stringify({ type: 'object', properties: { tags: { type: 'array', items: { type: 'string' }, maxItems: 5 } }, required: ['tags'] }) } },
  { id: 'extract', label: 'Extract fields (JSON)', draft: { name: 'extracted', output: 'json', maxNewTokens: 160,
    prompt: 'Read this page and fill in the fields.\n\nTitle: {title}\nURL: {url}\n\n{text}',
    schema: JSON.stringify({ type: 'object', properties: { people: { type: 'array', items: { type: 'string' } }, places: { type: 'array', items: { type: 'string' } }, year: { type: 'integer' } } }) } },
  { id: 'translate-fr', label: 'Translation draft (to French)', draft: { name: 'translation-fr', output: 'text', maxNewTokens: 400, chunkChars: 1200,
    prompt: 'Translate this text into French. Output only the translation.\n\n{text}' } }
];

/** Job params from a draft (the prompt gets {text} appended when the instruction does not place it). */
export function draftParams(d: PromptDraft): Record<string, ParamValue> {
  const prompt = d.prompt.includes('{text}') ? d.prompt : `${d.prompt.trim()}\n\nTitle: {title}\n\n{text}`;
  const p: Record<string, ParamValue> = { prompt, output: d.output, max_new_tokens: d.maxNewTokens ?? GENERATE_DEFAULT_TOKENS[d.output] };
  if (d.system) p.system = d.system;
  if (d.output === 'label' && d.labels) p.labels = d.labels;
  if (d.output === 'json' && d.schema !== undefined) p.schema = d.schema;
  return p;
}

/**
 * A full job spec from a draft and the pinned base spec of its model (one of the generate examples).
 * Returns the spec and its validation errors.
 */
export function specFromDraft(base: JobSpec, d: PromptDraft, source: JobSpec['source']): { spec: JobSpec; errors: string[] } {
  const spec = structuredClone(base);
  spec.name = (d.name || 'prompt-job').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'prompt-job';
  spec.preset = 'generate';
  spec.task = 'text-generation';
  spec.params = draftParams(d);
  spec.output = { kind: d.output === 'json' ? 'json' : 'text' };
  spec.chunking = { unit: 'characters', max: Math.min(8000, Math.max(300, d.chunkChars ?? 3000)) };
  spec.source = source;
  return { spec, errors: validateJob(spec).errors };
}

/** A base spec running another pinned model (from a model pick): same job, other runtime and model, no ladder. */
export function baseWithModel(base: JobSpec, pick: { runtime: string; model: JobSpec['model'] }): JobSpec {
  const { main_weight: _, ...verification } = base.verification;
  return { ...structuredClone(base), runtime: pick.runtime, model: structuredClone(pick.model), alternates: undefined, verification };
}

// ---- "Describe what you want" → a draft ----

const quoted = (s: string) => [...s.matchAll(/["“']([^"”']{1,60})["”']/g)].map(m => m[1]!.trim());

/**
 * Turns a plain-language request into an editable draft. Rules, not a model: it picks the output
 * mode from the words used, pulls a label list from "one of a, b or c" / quoted words, and builds
 * a small JSON schema from "as JSON with x, y and z". The person checks it and previews it on sample
 * pages before launching.
 */
export function proposeDraft(description: string): PromptDraft {
  const text = description.trim().replace(/\s+/g, ' ');
  const low = text.toLowerCase();
  const name = low.replace(/[^a-z0-9 ]+/g, ' ').split(' ').filter(w => w.length > 2).slice(0, 4).join('-') || 'prompt-job';
  const base = { name, prompt: `${text.replace(/[.!?]*$/, '.')}\n\nTitle: {title}\n\n{text}` };

  // Labels: "one of a, b or c", "classify as a / b / c", or quoted words.
  const oneOf = /(?:one of|among|as either|into|classify(?: it)? as|label(?: it)? as)\s*:?\s*([^.;]+)/i.exec(text)?.[1];
  let labels = quoted(text);
  if (labels.length < 2 && oneOf) labels = oneOf.split(/\s*(?:,|\/|\bor\b|\band\b)\s*/i).map(x => x.trim().replace(/[.)]$/, '')).filter(x => x && x.length <= 40);
  // Ratings: "rate … 1-5", "score from 1 to 10".
  const scale = /\b(?:rate|score|grade|rank)\b[^.]*?\b(\d{1,2})\s*(?:-|–|to)\s*(\d{1,2})\b/i.exec(text);
  if (scale) {
    const lo = Number(scale[1]), hi = Number(scale[2]);
    if (hi > lo && hi - lo <= 10) {
      const why = /\bwhy\b|\breason|\bexplain/i.test(text);
      return { ...base, output: 'json', maxNewTokens: why ? 120 : 30,
        schema: JSON.stringify({ type: 'object', properties: { score: { type: 'integer' }, ...(why ? { reason: { type: 'string', maxLength: 300 } } : {}) }, required: why ? ['score', 'reason'] : ['score'] }) };
    }
  }
  if (/\b(classify|categori[sz]e|label|which (topic|category|type)|is it (a|an))\b/i.test(text) && labels.length >= 2)
    return { ...base, output: 'label', labels: labels.slice(0, 50), maxNewTokens: 12 };

  // JSON: "as JSON", "list … and their …", "extract".
  if (/\bjson\b|\bextract\b|\bfields?\b|\blist (the|all|every)\b/i.test(text)) {
    const fields = /(?:with|fields?|keys?)\s*:?\s*([a-z_ ,]+?)(?:\.|$| for each| from| as | in )/i.exec(text + ' ')?.[1]
      ?.split(/\s*(?:,|\band\b)\s*/).map(f => f.trim().toLowerCase().replace(/\s+/g, '_')).filter(f => /^[a-z_]\w{0,39}$/.test(f)) ?? [];
    const props: Record<string, unknown> = {};
    if (fields.length >= 1) for (const f of fields.slice(0, 16)) props[f] = /price|count|number|year|age|amount/.test(f) ? { type: 'number' } : { type: 'string' };
    else props.items = { type: 'array', items: { type: 'string' }, maxItems: 20 };
    const listOf = /\blist\b/i.test(text) && fields.length > 1;
    const schema = listOf
      ? { type: 'object', properties: Object.fromEntries(Object.keys(props).map(k => [k + 's', { type: 'array', items: props[k] }])) }
      : { type: 'object', properties: props };
    return { ...base, output: 'json', maxNewTokens: 250, schema: JSON.stringify(schema) };
  }
  if (/\btranslat/i.test(text)) return { ...base, output: 'text', maxNewTokens: 400, chunkChars: 1200, prompt: `${text.replace(/[.!?]*$/, '.')} Output only the translation.\n\n{text}` };
  const short = /\b(one|a single|short|brief|tweet|headline|title|sentence)\b/i.test(text);
  return { ...base, output: 'text', maxNewTokens: short ? 80 : 200 };
}
