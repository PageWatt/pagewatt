// "Prompt over pages" (preset "generate", SPEC.md §5.2): one prompt template applied to every page or
// passage of a job's public sources, run by a small instruct LLM in contributors' browsers.
//
// Everything here is declarative data: a template with slots, an output mode, a label set or a small
// JSON schema. No code travels with the job. Decoding is greedy (temperature 0) so two browsers on
// the same backend normally produce the same output, which is what makes duplicates comparable.

import type { ParamValue } from './index.ts';
import { normalizeWords, wordErrorRate } from './verify.ts';

export type GenerateMode = 'text' | 'label' | 'json';

/** Slots a template may use. {text} is required. */
export const GENERATE_SLOTS = ['text', 'title', 'url'] as const;
export const GENERATE_LIMITS = {
  template: 2000,
  system: 1000,
  labels: 50,
  labelLength: 60,
  maxNewTokens: 512,
  schemaProperties: 16,
  schemaBytes: 4000
};
/** Default max_new_tokens per mode. */
export const GENERATE_DEFAULT_TOKENS: Record<GenerateMode, number> = { text: 160, label: 12, json: 200 };
/**
 * Duplicate tolerance for text mode: word error rate between two outputs, after normalization.
 * Greedy decoding on the same backend is normally identical; small float differences between GPUs
 * can flip a token, and the rest of the answer then drifts. 0.25 accepts a late drift.
 */
export const GENERATE_TEXT_TOLERANCE = 0.25;
/**
 * A drift that starts earlier is still accepted when both answers share their opening words: greedy
 * decoding writes the same tokens until the first one that flips, so an honest pair has a common prefix,
 * which a browser that did not run the model cannot guess. At least this share of the shorter answer
 * (and GENERATE_PREFIX_MIN_WORDS words) must be identical.
 */
export const GENERATE_PREFIX_SHARE = 0.3;
export const GENERATE_PREFIX_MIN_WORDS = 8;

const PARAMS = new Set(['prompt', 'system', 'output', 'labels', 'schema', 'max_new_tokens', 'do_sample']);

// ---- JSON schema subset ----

export type FieldType = 'string' | 'number' | 'integer' | 'boolean';
export interface FieldSchema { type: FieldType | 'array'; items?: { type: FieldType }; enum?: string[]; maxLength?: number; maxItems?: number }
export interface ObjectSchema { type: 'object'; properties: Record<string, FieldSchema>; required?: string[] }

const SCALARS = new Set(['string', 'number', 'integer', 'boolean']);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Parses and checks a schema in the supported subset: a flat object of scalars, enums and lists of scalars. */
export function parseSchema(text: unknown): { schema?: ObjectSchema; errors: string[] } {
  const errors: string[] = [];
  if (typeof text !== 'string' || text.length > GENERATE_LIMITS.schemaBytes) return { errors: [`params.schema: a JSON schema as a string, at most ${GENERATE_LIMITS.schemaBytes} characters`] };
  let s: unknown;
  try { s = JSON.parse(text); } catch { return { errors: ['params.schema: not valid JSON'] }; }
  if (!isObj(s) || s.type !== 'object' || !isObj(s.properties)) return { errors: ['params.schema: must be {"type":"object","properties":{…}}'] };
  for (const k of Object.keys(s)) if (!['type', 'properties', 'required', 'additionalProperties'].includes(k)) errors.push(`params.schema: unsupported keyword "${k}"`);
  if (s.additionalProperties !== undefined && s.additionalProperties !== false) errors.push('params.schema.additionalProperties: only false (extra fields are always refused)');
  const props = Object.entries(s.properties);
  if (props.length === 0 || props.length > GENERATE_LIMITS.schemaProperties) errors.push(`params.schema.properties: 1 to ${GENERATE_LIMITS.schemaProperties} fields`);
  for (const [name, f] of props) {
    const p = `params.schema.properties.${name}`;
    if (!/^[A-Za-z_][\w]{0,39}$/.test(name)) errors.push(`${p}: field names are letters, digits and _`);
    if (!isObj(f)) { errors.push(`${p}: must be an object`); continue; }
    for (const k of Object.keys(f)) if (!['type', 'items', 'enum', 'maxLength', 'maxItems', 'description'].includes(k)) errors.push(`${p}: unsupported keyword "${k}"`);
    if (f.type === 'array') {
      if (!isObj(f.items) || !SCALARS.has(String(f.items.type)) || Object.keys(f.items).length !== 1) errors.push(`${p}.items: {"type": string|number|integer|boolean}`);
      if (f.maxItems !== undefined && (!Number.isInteger(f.maxItems) || (f.maxItems as number) < 1)) errors.push(`${p}.maxItems: positive integer`);
    } else if (!SCALARS.has(String(f.type))) errors.push(`${p}.type: string, number, integer, boolean or array`);
    if (f.enum !== undefined && (f.type !== 'string' || !Array.isArray(f.enum) || f.enum.length === 0 || f.enum.some(x => typeof x !== 'string')))
      errors.push(`${p}.enum: a list of strings, on a string field`);
    if (f.maxLength !== undefined && (!Number.isInteger(f.maxLength) || (f.maxLength as number) < 1)) errors.push(`${p}.maxLength: positive integer`);
  }
  const req = s.required;
  if (req !== undefined && (!Array.isArray(req) || req.some(r => typeof r !== 'string' || !(r in (s as any).properties)))) errors.push('params.schema.required: names of fields in properties');
  return errors.length ? { errors } : { schema: s as unknown as ObjectSchema, errors };
}

/** Checks a value against a schema of the subset. Returns the problems found (empty when valid). */
export function checkAgainstSchema(schema: ObjectSchema, v: unknown): string[] {
  if (!isObj(v)) return ['not a JSON object'];
  const out: string[] = [];
  for (const k of Object.keys(v)) if (!(k in schema.properties)) out.push(`unexpected field "${k}"`);
  for (const r of schema.required ?? []) if (!(r in v)) out.push(`missing field "${r}"`);
  const scalar = (t: FieldType, x: unknown) =>
    t === 'string' ? typeof x === 'string' : t === 'boolean' ? typeof x === 'boolean'
      : t === 'integer' ? Number.isInteger(x) : typeof x === 'number' && Number.isFinite(x);
  for (const [k, f] of Object.entries(schema.properties)) {
    if (!(k in v)) continue;
    const x = v[k];
    if (f.type === 'array') {
      if (!Array.isArray(x) || !x.every(y => scalar(f.items!.type, y))) out.push(`${k}: must be a list of ${f.items!.type}`);
      else if (f.maxItems !== undefined && x.length > f.maxItems) out.push(`${k}: at most ${f.maxItems} items`);
    } else if (!scalar(f.type, x)) out.push(`${k}: must be ${f.type}`);
    else if (f.enum && !f.enum.includes(x as string)) out.push(`${k}: must be one of ${f.enum.join(', ')}`);
    else if (f.maxLength !== undefined && typeof x === 'string' && x.length > f.maxLength) out.push(`${k}: at most ${f.maxLength} characters`);
  }
  return out;
}

// ---- Params ----

export interface GenerateParams {
  prompt: string;
  system?: string;
  output: GenerateMode;
  labels?: string[];
  schema?: ObjectSchema;
  maxNewTokens: number;
}

/** Validates the params of a "generate" job (strict: unknown params and sampling are refused). */
export function validateGenerateParams(params: Record<string, ParamValue> | undefined, outputKind: unknown): string[] {
  const errors: string[] = [];
  const p = params ?? {};
  for (const k of Object.keys(p)) if (!PARAMS.has(k)) errors.push(`params.${k}: not allowed for preset "generate" (allowed: ${[...PARAMS].join(', ')})`);
  if (typeof p.prompt !== 'string' || !p.prompt.trim()) errors.push('params.prompt: a prompt template with a {text} slot');
  else {
    if (p.prompt.length > GENERATE_LIMITS.template) errors.push(`params.prompt: at most ${GENERATE_LIMITS.template} characters`);
    if (!p.prompt.includes('{text}')) errors.push('params.prompt: must contain {text}');
    for (const m of p.prompt.matchAll(/\{([^{}]*)\}/g))
      if (!(GENERATE_SLOTS as readonly string[]).includes(m[1]!)) errors.push(`params.prompt: unknown slot {${m[1]}} (use {text}, {title}, {url})`);
  }
  if (p.system !== undefined && (typeof p.system !== 'string' || p.system.length > GENERATE_LIMITS.system)) errors.push(`params.system: text, at most ${GENERATE_LIMITS.system} characters`);
  const mode = p.output;
  if (mode !== 'text' && mode !== 'label' && mode !== 'json') errors.push('params.output: text, label or json');
  if (mode === 'label') {
    const l = p.labels;
    if (!Array.isArray(l) || l.length < 2 || l.length > GENERATE_LIMITS.labels) errors.push(`params.labels: 2 to ${GENERATE_LIMITS.labels} labels`);
    else {
      if (l.some(x => !x.trim() || x.length > GENERATE_LIMITS.labelLength)) errors.push(`params.labels: each 1 to ${GENERATE_LIMITS.labelLength} characters`);
      if (new Set(l.map(normalizeLabel)).size !== l.length) errors.push('params.labels: labels must differ (ignoring case and punctuation)');
    }
  } else if (p.labels !== undefined) errors.push('params.labels: only with output "label"');
  if (mode === 'json') errors.push(...parseSchema(p.schema).errors);
  else if (p.schema !== undefined) errors.push('params.schema: only with output "json"');
  if (p.max_new_tokens !== undefined && (!Number.isInteger(p.max_new_tokens) || (p.max_new_tokens as number) < 1 || (p.max_new_tokens as number) > GENERATE_LIMITS.maxNewTokens))
    errors.push(`params.max_new_tokens: integer from 1 to ${GENERATE_LIMITS.maxNewTokens}`);
  if (p.do_sample !== undefined && p.do_sample !== false) errors.push('params.do_sample: only false (greedy decoding, so results can be checked)');
  const wantKind = mode === 'json' ? 'json' : 'text';
  if ((mode === 'text' || mode === 'label' || mode === 'json') && outputKind !== wantKind) errors.push(`output.kind: "${wantKind}" for output mode "${mode}"`);
  return errors;
}

/** Reads validated params. Call validateGenerateParams first. */
export function generateParams(params: Record<string, ParamValue> | undefined): GenerateParams {
  const p = params ?? {};
  const output = p.output as GenerateMode;
  return {
    prompt: p.prompt as string,
    system: p.system as string | undefined,
    output,
    labels: p.labels as string[] | undefined,
    schema: output === 'json' ? parseSchema(p.schema).schema : undefined,
    maxNewTokens: (p.max_new_tokens as number | undefined) ?? GENERATE_DEFAULT_TOKENS[output]
  };
}

// ---- Inputs: text plus the page's title and URL ----

export interface GenerateInput { text: string; title?: string; url?: string }

/** A generate task's input string: plain text, or this JSON envelope when the page's title/URL are known. */
export function encodeGenerateInput(x: GenerateInput): string {
  return x.title || x.url ? JSON.stringify({ text: x.text, title: x.title, url: x.url }) : x.text;
}

export function decodeGenerateInput(s: string): GenerateInput {
  if (s.startsWith('{"text":')) {
    try {
      const o = JSON.parse(s);
      if (isObj(o) && typeof o.text === 'string')
        return { text: o.text, title: typeof o.title === 'string' ? o.title : undefined, url: typeof o.url === 'string' ? o.url : undefined };
    } catch { /* plain text that happens to start like JSON */ }
  }
  return { text: s };
}

/** Fills the template's slots. Slot values are inserted as is, once (no recursive expansion). */
export function renderPrompt(template: string, x: GenerateInput): string {
  return template.replace(/\{(text|title|url)\}/g, (_, k: 'text' | 'title' | 'url') => x[k] ?? '');
}

/** Instruction appended to the user message so small models answer in the expected shape. */
export function modeInstruction(p: GenerateParams): string {
  if (p.output === 'label') return `\n\nAnswer with exactly one of these labels and nothing else: ${p.labels!.join(' | ')}`;
  if (p.output === 'json') return `\n\nAnswer with one JSON object only, no other text, matching this schema: ${JSON.stringify(p.schema)}`;
  return '';
}

/** Chat messages for one input. */
export function generateMessages(p: GenerateParams, x: GenerateInput): Array<{ role: 'system' | 'user'; content: string }> {
  const out: Array<{ role: 'system' | 'user'; content: string }> = [];
  if (p.system) out.push({ role: 'system', content: p.system });
  out.push({ role: 'user', content: renderPrompt(p.prompt, x) + modeInstruction(p) });
  return out;
}

// ---- Outputs ----

export const normalizeLabel = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Turns the model's raw answer into the job's result: the text (trimmed), the exact label from the
 * set, or the parsed JSON object. Throws when the answer does not fit: such results are never stored.
 */
export function parseGenerated(p: GenerateParams, raw: string): unknown {
  const t = raw.trim();
  if (p.output === 'text') {
    if (!t) throw new Error('The model returned no text.');
    return t;
  }
  if (p.output === 'label') {
    const n = normalizeLabel(t.split('\n')[0]!.replace(/^(label|answer)\s*:/i, ''));
    const exact = p.labels!.find(l => normalizeLabel(l) === n);
    if (exact) return exact;
    // "Sports." or "The label is: Sports" — accept only when exactly one label appears as a whole phrase.
    const hits = p.labels!.filter(l => new RegExp(`(^| )${escape(normalizeLabel(l))}( |$)`).test(n));
    if (hits.length === 1) return hits[0]!;
    throw new Error(`The answer is not one of the labels: "${t.slice(0, 60)}"`);
  }
  const start = t.indexOf('{'), end = t.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('The answer has no JSON object.');
  let v: unknown;
  try { v = JSON.parse(t.slice(start, end + 1)); } catch { throw new Error('The answer is not valid JSON.'); }
  const problems = checkAgainstSchema(p.schema!, v);
  if (problems.length) throw new Error(`The JSON does not match the schema: ${problems.slice(0, 3).join('; ')}`);
  return v;
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Is a submitted output well formed for this job (checked by the platform before it is stored)? */
export function checkGenerated(p: GenerateParams, out: unknown): boolean {
  if (p.output === 'text') return typeof out === 'string' && out.trim().length > 0;
  if (p.output === 'label') return typeof out === 'string' && p.labels!.includes(out);
  return checkAgainstSchema(p.schema!, out).length === 0;
}

/** Text mode: word error rate within tolerance, or a common opening long enough to show the same greedy run (see above). */
export function sameGeneratedText(a: string, b: string, tolerance = GENERATE_TEXT_TOLERANCE): boolean {
  if (wordErrorRate(a, b) <= tolerance) return true;
  const x = normalizeWords(a), y = normalizeWords(b);
  let k = 0;
  while (k < x.length && k < y.length && x[k] === y[k]) k++;
  return k >= GENERATE_PREFIX_MIN_WORDS && k >= GENERATE_PREFIX_SHARE * Math.min(x.length, y.length);
}

/**
 * Do two outputs agree? Labels: identical. JSON: same fields, identical strings, booleans and lists,
 * numbers within `tolerance` (absolute). Text: sameGeneratedText.
 */
export function sameGenerated(p: GenerateParams, a: unknown, b: unknown, tolerance?: number): boolean {
  if (p.output === 'label') return typeof a === 'string' && a === b;
  if (p.output === 'text') return typeof a === 'string' && typeof b === 'string' && sameGeneratedText(a, b, tolerance);
  if (!isObj(a) || !isObj(b)) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    const x = a[k], y = b[k];
    if (typeof x === 'number' && typeof y === 'number') { if (Math.abs(x - y) > (tolerance ?? 0)) return false; }
    else if (JSON.stringify(x) !== JSON.stringify(y)) return false;
  }
  return true;
}
