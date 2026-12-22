// Buyer orders (SPEC §8.1): a job manifest plus a bid, signed by the buyer's own Ed25519 key.
// The signature is the buyer's proof of authorship: the platform keeps it with the order, and no
// one else (not even the platform) can make an order in that buyer's name.
//
// The signed bytes are the exact UTF-8 text of the order as sent (no re-encoding), so any JSON
// formatting works and nothing has to be normalized before checking.

import { isPublicUrl, type JobSpec } from './index.ts';

export interface OrderInput { ref: string; input: string; title?: string; url?: string }

/**
 * Where an order's inputs come from, instead of listing them: the platform reads it in steps (public https
 * URLs only) and cuts pages into passages like a site's own sitemap job.
 * - sitemap: every page of a public sitemap (or sitemap index)
 * - urls:    pages to read, or, for audio and image tasks, the media files themselves
 * - list:    a public file of inputs: one URL per line ("lines"), or JSON Lines of {"url"} or {"ref", "input"}
 *            (ref: the public https page the text comes from)
 */
export type OrderSource =
  | { type: 'sitemap'; url: string }
  | { type: 'urls'; urls: string[] }
  | { type: 'list'; url: string; format?: 'lines' | 'jsonl' };

export interface BuyOrder {
  v: 1;
  /** Id of the buyer's registered key that signed this order. */
  kid: string;
  /** When it was signed (ISO 8601). Orders older than ORDER_MAX_AGE_MS are refused. */
  created: string;
  job: JobSpec;
  /** Public content only: each input names the public page it comes from (ref, an https URL). Empty with `from`. */
  inputs: OrderInput[];
  /** Instead of inputs: a sitemap, URLs or a list file the platform reads (see OrderSource). */
  from?: OrderSource;
  /**
   * The price is the most the buyer pays. With a minimum (minUsdPerUnit or minUsdPerHour, below the price) the bid is
   * automatic: it starts at the minimum and moves inside that range after each auction, up while it misses work and
   * down while it gets all it wants.
   */
  bid: { usdPerUnit?: number; usdPerHour?: number; minUsdPerUnit?: number; minUsdPerHour?: number; budgetUsd: number; deadline?: string };
}

export interface SignedOrder { order: string; signature: string }

export const ORDER_MAX_AGE_MS = 24 * 3600_000;

const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const utf8 = (s: string) => new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>;

/** A new buyer key pair. Keep the private JWK secret; register the public one. */
export async function newBuyerKey(): Promise<{ privateJwk: JsonWebKey; publicJwk: JsonWebKey }> {
  const k = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
  return { privateJwk: await crypto.subtle.exportKey('jwk', k.privateKey) as JsonWebKey, publicJwk: await crypto.subtle.exportKey('jwk', k.publicKey) as JsonWebKey };
}

/** Signs an order with the buyer's private key (JWK or CryptoKey). */
export async function signOrder(order: BuyOrder | string, privateKey: JsonWebKey | CryptoKey): Promise<SignedOrder> {
  const text = typeof order === 'string' ? order : JSON.stringify(order);
  const key = privateKey instanceof CryptoKey ? privateKey
    : await crypto.subtle.importKey('jwk', privateKey as JsonWebKey, { name: 'Ed25519' }, false, ['sign']);
  return { order: text, signature: b64url(await crypto.subtle.sign('Ed25519', key, utf8(text))) };
}

/** Checks a signed order against the buyer's public key (its "x", base64url). */
export async function verifyOrder(s: SignedOrder, publicX: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: publicX }, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, fromB64url(s.signature), utf8(s.order));
  } catch { return false; }
}

/** A public key's id: the first 16 characters of the SHA-256 of its "x" (base64url). */
export async function keyId(publicX: string): Promise<string> {
  return b64url(await crypto.subtle.digest('SHA-256', utf8(publicX))).slice(0, 16);
}

/** The order's shape (not its job spec, which validateJob checks). */
export function orderProblems(o: unknown): string[] {
  const p: string[] = [];
  if (typeof o !== 'object' || o === null) return ['order: a JSON object'];
  const r = o as Record<string, unknown>;
  if (r.v !== 1) p.push('v: 1');
  if (typeof r.kid !== 'string') p.push('kid: the id of your registered key');
  if (typeof r.created !== 'string' || Number.isNaN(Date.parse(r.created))) p.push('created: an ISO date');
  if (typeof r.job !== 'object' || r.job === null) p.push('job: a job spec');
  if (r.from !== undefined) {
    p.push(...sourceProblems(r.from));
    if (!Array.isArray(r.inputs) || r.inputs.length) p.push('inputs: [] when the order reads its inputs from `from`');
  } else if (!Array.isArray(r.inputs) || r.inputs.length === 0) p.push('inputs: [{ref, input}], or from: a sitemap, URLs or a list file');
  else if (r.inputs.some(x => typeof x?.ref !== 'string' || typeof x?.input !== 'string')) p.push('inputs: each needs ref (its public page URL) and input (text, or a public URL for media)');
  const b = r.bid as Record<string, unknown> | undefined;
  if (typeof b !== 'object' || b === null) p.push('bid: {usdPerUnit or usdPerHour, budgetUsd, deadline?}');
  else {
    if (typeof b.usdPerUnit !== 'number' && typeof b.usdPerHour !== 'number') p.push('bid: usdPerUnit (per market unit) or usdPerHour (per reference hour)');
    if (typeof b.budgetUsd !== 'number' || !(b.budgetUsd > 0)) p.push('bid.budgetUsd: a positive amount');
    for (const k of ['minUsdPerUnit', 'minUsdPerHour']) if (b[k] !== undefined && (typeof b[k] !== 'number' || !((b[k] as number) > 0))) p.push(`bid.${k}: a positive price, below the bid's price`);
    if (b.deadline !== undefined && (typeof b.deadline !== 'string' || Number.isNaN(Date.parse(b.deadline)))) p.push('bid.deadline: an ISO date');
  }
  return p;
}

/** Most URLs one order can list in from.urls (a list file holds more). */
export const MAX_SOURCE_URLS = 20_000;

const httpsPublic = (u: unknown) => typeof u === 'string' && u.startsWith('https://') && isPublicUrl(u);

/** Shape of an order's `from`: public https URLs only (the platform reads them as an anonymous visitor). */
export function sourceProblems(f: unknown): string[] {
  if (typeof f !== 'object' || f === null) return ['from: {type: "sitemap" | "urls" | "list", …}'];
  const s = f as Record<string, unknown>;
  if (s.type === 'sitemap' || s.type === 'list') {
    if (!httpsPublic(s.url)) return [`from.url: a public https URL`];
    if (s.type === 'list' && s.format !== undefined && s.format !== 'lines' && s.format !== 'jsonl') return ['from.format: "lines" or "jsonl"'];
    return [];
  }
  if (s.type === 'urls') {
    if (!Array.isArray(s.urls) || !s.urls.length || s.urls.length > MAX_SOURCE_URLS) return [`from.urls: 1 to ${MAX_SOURCE_URLS} URLs`];
    const bad = s.urls.findIndex(u => !httpsPublic(u));
    return bad >= 0 ? [`from.urls[${bad}]: a public https URL`] : [];
  }
  return ['from.type: "sitemap", "urls" or "list"'];
}

// ---- Personal data patterns (SPEC §8.1, check 4) ----
// Public pages can still contain personal data (a contact email, a phone number). Matches don't
// refuse an order: they send it to human review with the findings. False positives are expected.

export interface PersonalDataFinding { kind: 'email' | 'phone' | 'card' | 'iban'; input: number; sample: string }

const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g;
const PHONE = /(?:\+|00)[1-9][0-9 .\-()]{8,16}[0-9]|\b0[1-9](?:[ .-]?[0-9]{2}){4}\b/g;
const CARD = /\b(?:[0-9][ -]?){13,19}\b/g;
const IBAN = /\b[A-Z]{2}[0-9]{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g;

function luhn(digits: string) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}
function ibanOk(s: string) {
  const v = s.replace(/ /g, '');
  if (v.length < 15 || v.length > 34) return false;
  const moved = (v.slice(4) + v.slice(0, 4)).replace(/[A-Z]/g, c => String(c.charCodeAt(0) - 55));
  let r = 0;
  for (const ch of moved) r = (r * 10 + Number(ch)) % 97;
  return r === 1;
}
const mask = (s: string) => s.length <= 6 ? '***' : `${s.slice(0, 3)}…${s.slice(-2)}`;

/** Personal data patterns in text inputs (at most `max` findings). Media URLs are not scanned. */
export function personalData(inputs: Array<{ input: string }>, max = 20): PersonalDataFinding[] {
  const out: PersonalDataFinding[] = [];
  const add = (kind: PersonalDataFinding['kind'], input: number, m: string) => { if (out.length < max) out.push({ kind, input, sample: mask(m) }); };
  inputs.forEach((x, i) => {
    let t = x.input;
    if (/^https?:\/\//.test(t) && !/\s/.test(t)) return;
    for (const m of t.match(EMAIL) ?? []) add('email', i, m);
    t = t.replace(EMAIL, ' ');
    // Cards and IBANs first, then removed, so their digit groups don't also read as phone numbers.
    for (const m of t.match(IBAN) ?? []) if (ibanOk(m)) { add('iban', i, m); t = t.replace(m, ' '); }
    for (const m of t.match(CARD) ?? []) { const d = m.replace(/\D/g, ''); if (d.length >= 13 && luhn(d) && !/^(\d)\1+$/.test(d)) { add('card', i, m); t = t.replace(m, ' '); } }
    for (const m of t.match(PHONE) ?? []) if (m.replace(/\D/g, '').length >= 9) add('phone', i, m);
  });
  return out;
}

/** The patterns and checks above, for the pseudonymizer (@pagewatt/fragment). Global regexes: reset lastIndex or use replace/match. */
export const PERSONAL_PATTERNS = { EMAIL, PHONE, CARD, IBAN, luhn, ibanOk };
