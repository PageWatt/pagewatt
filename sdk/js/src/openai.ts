// OpenAI-compatible batch files: turn a batch input file (JSON Lines of {custom_id, method, url, body}) into
// PageWatt order inputs, and PageWatt results back into the batch output format, so existing pipelines keep
// their files. Supported: /v1/embeddings and /v1/chat/completions. The model is chosen by the PageWatt job,
// not by body.model. Every line still needs a public https page as its ref: by default custom_id when it is
// one, else body.metadata.pagewatt_ref; give `ref` to decide otherwise.

import type { OrderInput, Result } from './index.ts';

export interface OpenAIBatchLine { custom_id: string; method?: string; url: string; body: Record<string, unknown> }

const SEP = '#pw';

const defaultRef = (l: OpenAIBatchLine) => {
  const meta = l.body.metadata as Record<string, unknown> | undefined;
  const ref = /^https:\/\//.test(l.custom_id) ? l.custom_id : meta?.pagewatt_ref;
  if (typeof ref !== 'string') throw new Error(`line ${l.custom_id}: no public page for it (custom_id or body.metadata.pagewatt_ref, an https URL)`);
  return ref;
};

/** The text a chat request asks about: its messages, as "role: content" lines. */
function chatText(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
  return messages.map(m => {
    const c = typeof m.content === 'string' ? m.content
      : Array.isArray(m.content) ? m.content.map(p => (p as { text?: string }).text ?? '').join('') : '';
    return messages.length === 1 ? c : `${m.role}: ${c}`;
  }).join('\n');
}

/**
 * OpenAI batch lines (objects or JSONL text) → PageWatt inputs. An embeddings line with an array of inputs
 * becomes several inputs; their refs carry the line's custom_id and position so results find their way back.
 */
export function fromOpenAIBatch(lines: OpenAIBatchLine[] | string, ref: (l: OpenAIBatchLine) => string = defaultRef): OrderInput[] {
  const list: OpenAIBatchLine[] = typeof lines === 'string' ? lines.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l)) : lines;
  const out: OrderInput[] = [];
  for (const l of list) {
    const page = ref(l).split('#')[0]!;
    const tag = (i: number) => `${page}${SEP}${encodeURIComponent(l.custom_id)}.${i}`;
    if (l.url === '/v1/embeddings') {
      const input = l.body.input;
      const texts = Array.isArray(input) ? input : [input];
      if (!texts.every(t => typeof t === 'string')) throw new Error(`line ${l.custom_id}: embeddings input must be text (token arrays are not supported)`);
      texts.forEach((t, i) => out.push({ ref: tag(i), input: t as string, url: page }));
    } else if (l.url === '/v1/chat/completions') {
      out.push({ ref: tag(0), input: chatText(l.body), url: page });
    } else throw new Error(`line ${l.custom_id}: ${l.url} is not supported (embeddings and chat completions are)`);
  }
  return out;
}

/** The embedding vector of a result, whatever nesting the runtime returned ([[…]] or […]). */
function vector(output: unknown): number[] {
  let v = output;
  while (Array.isArray(v) && v.length === 1 && Array.isArray(v[0])) v = v[0];
  return v as number[];
}
const textOf = (output: unknown): string =>
  typeof output === 'string' ? output : (output as { text?: string })?.text ?? JSON.stringify(output);

/**
 * PageWatt results → OpenAI batch output lines (JSONL text), in the order of the input lines given.
 * Lines with no result yet get an error entry ("not finished").
 */
export function toOpenAIBatch(lines: OpenAIBatchLine[] | string, results: Result[], model = 'pagewatt'): string {
  const list: OpenAIBatchLine[] = typeof lines === 'string' ? lines.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l)) : lines;
  const byId = new Map<string, Map<number, Result>>();
  for (const r of results) {
    const k = r.ref.lastIndexOf(SEP);
    if (k < 0) continue;
    const rest = r.ref.slice(k + SEP.length), dot = rest.lastIndexOf('.');
    const id = decodeURIComponent(rest.slice(0, dot)), i = Number(rest.slice(dot + 1));
    if (!byId.has(id)) byId.set(id, new Map());
    byId.get(id)!.set(i, r);
  }
  return list.map((l, n) => {
    const got = byId.get(l.custom_id);
    const count = l.url === '/v1/embeddings' && Array.isArray(l.body.input) ? l.body.input.length : 1;
    const done = got && got.size >= count;
    const line = { id: `batch_req_${n}`, custom_id: l.custom_id, response: null as unknown, error: null as unknown };
    if (!done) line.error = { code: 'not_finished', message: 'PageWatt has no result for this line yet.' };
    else if (l.url === '/v1/embeddings') line.response = { status_code: 200, body: {
      object: 'list', model, data: [...Array(count).keys()].map(i => ({ object: 'embedding', index: i, embedding: vector(got.get(i)!.output) })) } };
    else line.response = { status_code: 200, body: {
      object: 'chat.completion', model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: textOf(got.get(0)!.output) } }] } };
    return JSON.stringify(line);
  }).join('\n') + '\n';
}
