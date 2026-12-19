// PageWatt for buyers: send batches of AI work to the PageWatt market from JavaScript (Node 20+, Deno, Bun, browsers).
// No dependencies: Ed25519 signing through WebCrypto. Only public content: every input comes from a public https page.

export { fromOpenAIBatch, toOpenAIBatch, type OpenAIBatchLine } from './openai.ts';

export const API = 'https://api.pagewatt.com';
/** Most inputs one order lists inline; bigger batches are split into several orders (or use a source). */
export const MAX_ORDER_INPUTS = 20_000;

export interface OrderInput { ref: string; input: string; title?: string; url?: string }
export type OrderSource =
  | { type: 'sitemap'; url: string }
  | { type: 'urls'; urls: string[] }
  | { type: 'list'; url: string; format?: 'lines' | 'jsonl' };
export interface Result { seq: number; ref: string; output: unknown; verified: boolean }
/** A job spec (see https://pagewatt.com/docs/job-spec/); presetJob() gives tested ones. */
export type JobSpec = Record<string, unknown>;
export interface PrivateJwk { kty: 'OKP'; crv: 'Ed25519'; d: string; x: string }

export class PageWattError extends Error {
  constructor(public status: number, message: string, public errors: string[] = []) { super(`HTTP ${status}: ${message}`); }
}

const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const utf8 = (s: string) => new TextEncoder().encode(s);

async function request<T>(method: string, url: string, body?: unknown, raw = false): Promise<T> {
  const r = await fetch(url, { method, headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) {
    const text = await r.text();
    let j: { error?: string; errors?: string[] } = {};
    try { j = JSON.parse(text); } catch { /* not JSON */ }
    throw new PageWattError(r.status, j.error ?? (j.errors?.join('; ') || text.slice(0, 300)), j.errors);
  }
  return (raw ? await r.text() : await r.json()) as T;
}

/** A buyer's Ed25519 key. Keep `privateJwk` secret; register `publicJwk` in the dashboard (Buy compute). */
export class Key {
  private constructor(private key: CryptoKey, readonly privateJwk: PrivateJwk) {}

  static async create(): Promise<Key> {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
    return Key.fromJwk(await crypto.subtle.exportKey('jwk', pair.privateKey) as PrivateJwk);
  }

  /** Takes a private JWK, or the parsed content of the key file that the dashboard downloads ({kid, label, privateJwk}). */
  static async fromJwk(input: PrivateJwk | { privateJwk: PrivateJwk }): Promise<Key> {
    const jwk = input && 'privateJwk' in input ? input.privateJwk : input;
    if (jwk?.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !jwk.d || !jwk.x) throw new Error('expected a private Ed25519 JWK ({kty: OKP, crv: Ed25519, d, x})');
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, ['sign']);
    return new Key(key, { kty: 'OKP', crv: 'Ed25519', d: jwk.d, x: jwk.x });
  }

  get publicJwk() { return { kty: 'OKP', crv: 'Ed25519', x: this.privateJwk.x }; }

  /** The key's id, as the platform computes it: the first 16 characters of SHA-256(x), base64url. */
  async kid(): Promise<string> { return b64url(await crypto.subtle.digest('SHA-256', utf8(this.privateJwk.x))).slice(0, 16); }

  async sign(text: string): Promise<string> { return b64url(await crypto.subtle.sign('Ed25519', this.key, utf8(text))); }
}

/** A tested job spec from the market's presets (embed, transcribe, …). */
export async function presetJob(preset: string, api = API): Promise<JobSpec> {
  const { presets } = await request<{ presets: Array<{ id: string; job: JobSpec }> }>('GET', `${api}/v1/buy/presets`);
  const p = presets.find(x => x.id === preset);
  if (!p) throw new Error(`no preset "${preset}"; there are: ${presets.map(x => x.id).join(', ')}`);
  return p.job;
}

export interface SourceOptions { sitemap?: string; urls?: string[]; listUrl?: string; listFormat?: 'lines' | 'jsonl' }
export interface BidOptions { budgetUsd: number; usdPerHour?: number; usdPerUnit?: number; deadline?: string }

function sourceOf(o: SourceOptions): OrderSource | undefined {
  const given = [o.sitemap, o.urls, o.listUrl].filter(x => x !== undefined).length;
  if (given > 1) throw new Error('give one source: sitemap, urls or listUrl');
  if (o.sitemap !== undefined) return { type: 'sitemap', url: o.sitemap };
  if (o.urls !== undefined) return { type: 'urls', urls: [...o.urls] };
  if (o.listUrl !== undefined) return { type: 'list', url: o.listUrl, ...(o.listFormat ? { format: o.listFormat } : {}) };
  return undefined;
}

/** Talks to the PageWatt platform as one buyer (the organization whose key this is). */
export class Client {
  readonly api: string;
  constructor(readonly key: Key, api = API) { this.api = api.replace(/\/$/, ''); }

  /** The work, the market price, the capacity on sale at that price, and the estimated cost and time. */
  quote(job: JobSpec, opts: SourceOptions & { inputs?: Array<{ input: string } | string>; usdPerHour?: number } = {}) {
    const from = sourceOf(opts);
    return request<Record<string, unknown>>('POST', `${this.api}/v1/buy/quote`, {
      job, ...(from ? { from } : {}), ...(opts.usdPerHour !== undefined ? { usdPerHour: opts.usdPerHour } : {}),
      ...(opts.inputs ? { inputs: opts.inputs.map(x => ({ input: typeof x === 'string' ? x : x.input })) } : {})
    });
  }

  /** Signs and sends one order: inline inputs, or one source the platform reads (sitemap, urls or listUrl). */
  async order(job: JobSpec, opts: SourceOptions & BidOptions & { inputs?: OrderInput[] }): Promise<Order> {
    const from = sourceOf(opts);
    if ((from === undefined) === (opts.inputs === undefined)) throw new Error('give inputs, or one source (sitemap, urls or listUrl)');
    if (opts.usdPerHour === undefined && opts.usdPerUnit === undefined) throw new Error('give a price: usdPerHour (per reference hour) or usdPerUnit (per market unit)');
    const bid = { budgetUsd: opts.budgetUsd, ...(opts.usdPerHour !== undefined ? { usdPerHour: opts.usdPerHour } : {}),
      ...(opts.usdPerUnit !== undefined ? { usdPerUnit: opts.usdPerUnit } : {}), ...(opts.deadline ? { deadline: opts.deadline } : {}) };
    const order = JSON.stringify({ v: 1, kid: await this.key.kid(), created: new Date().toISOString(), job, inputs: opts.inputs ?? [], ...(from ? { from } : {}), bid });
    const out = await request<{ id: string; state: string; message?: string; flags?: string[] }>('POST', `${this.api}/v1/buy/orders`, { order, signature: await this.key.sign(order) });
    return new Order(this, out.id, out);
  }

  /** Like order(), but slices big inline batches into orders of `chunk` inputs, splitting the budget by size. */
  async batch(job: JobSpec, opts: SourceOptions & BidOptions & { inputs?: OrderInput[]; chunk?: number }): Promise<Order[]> {
    if (!opts.inputs) return [await this.order(job, opts)];
    const items = opts.inputs, chunk = Math.max(1, Math.min(opts.chunk ?? 5000, MAX_ORDER_INPUTS));
    if (!items.length) throw new Error('inputs is empty');
    const orders: Order[] = [];
    for (let i = 0; i < items.length; i += chunk) {
      const slice = items.slice(i, i + chunk);
      orders.push(await this.order(job, { ...opts, inputs: slice, budgetUsd: Math.round(opts.budgetUsd * slice.length / items.length * 1e6) / 1e6 }));
    }
    return orders;
  }

  get(id: string) { return new Order(this, id); }
}

/** One sent order. Its id is a capability: anyone holding it can read the order and its results. */
export class Order {
  constructor(readonly client: Client, readonly id: string, readonly created: Record<string, unknown> = {}) {}

  /** State (review, live, rejected, cancelled, killed), spend, progress and hourly signed receipts. */
  status() { return request<{ state: string; job: { status: { state: string } | null } } & Record<string, unknown>>('GET', `${this.client.api}/v1/buy/orders/${this.id}`); }

  /** Results in input order. With wait, keeps polling (every pollMs) until the work ends. */
  async *results(opts: { wait?: boolean; pollMs?: number; after?: number } = {}): AsyncGenerator<Result> {
    let after = opts.after ?? -1;
    for (;;) {
      const page = await request<{ results: Result[]; next: number; finished: boolean }>('GET', `${this.client.api}/v1/buy/orders/${this.id}/results?after=${after}&limit=1000`);
      yield* page.results;
      after = page.next;
      if (page.results.length === 1000) continue;
      if (!opts.wait || page.finished) return;
      await new Promise(r => setTimeout(r, opts.pollMs ?? 30_000));
    }
  }

  /** Every finished result as JSON Lines text. */
  jsonl() { return request<string>('GET', `${this.client.api}/v1/buy/orders/${this.id}/results?format=jsonl`, undefined, true); }
}
