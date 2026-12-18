// Live market (SPEC.md §7): a frequent batch auction with one uniform clearing price.
//
// What is traded: seconds of work on the reference device (the same measure as credits: 1 credit =
// 1 second, see credits.ts). Every tradable model has a reference speed, so a bid on any market
// (task + model) converts to a price per reference hour, and all bids and asks meet in one auction
// every interval. Each market's price is that clearing price converted to its own unit
// (1M tokens, 1 hour of audio, 1,000 images…).
//
// Money is in integers: prices in micro-dollars (µUSD) per reference hour, amounts in nano-dollars.
// Quantities are millicredits (thousandths of a reference second).

import type { JobSpec } from './index.ts';
import { workUnit } from './index.ts';
import { MILLI, referenceSpeed } from './credits.ts';

/** Seconds between two auctions. */
export const AUCTION_SECONDS = 10;
/** Default platform fee on settled market value (SPEC §8). The admin can change it (stored by the market). */
export const MARKET_FEE = 0.001;
/** Highest fee the admin can set. */
export const MAX_MARKET_FEE = 0.2;
/** Millicredits in one reference hour. */
export const HOUR_MILLI = 3600 * MILLI;
/** Characters per token, measured on the M1 bench corpus (embedding markets count tokens). */
export const CHARS_PER_TOKEN = 5.2;

export interface Order {
  id: string;
  /** µUSD per reference hour: a bid's limit, or an ask's reserve. */
  price: number;
  /** Millicredits wanted (bid) or offered (ask) in this interval. */
  qty: number;
}

export interface Clearing {
  /** µUSD per reference hour; null when nothing trades. */
  price: number | null;
  /** Millicredits traded. */
  volume: number;
  bids: Map<string, number>;
  asks: Map<string, number>;
}

/**
 * Uniform-price batch auction. The price is chosen where the most work trades; when a range of
 * prices trades the same amount, its midpoint (fair to both sides). Every winning bid pays that price
 * and every winning ask receives it. Orders exactly at the margin share what is left pro rata.
 */
export function clear(bids: Order[], asks: Order[]): Clearing {
  const b = bids.filter(o => o.qty > 0 && o.price >= 0), a = asks.filter(o => o.qty > 0 && o.price >= 0);
  const none: Clearing = { price: null, volume: 0, bids: new Map(), asks: new Map() };
  if (!b.length || !a.length) return none;
  const demand = (p: number) => b.reduce((s, o) => s + (o.price >= p ? o.qty : 0), 0);
  const supply = (p: number) => a.reduce((s, o) => s + (o.price <= p ? o.qty : 0), 0);
  const prices = [...new Set([...b, ...a].map(o => o.price))].sort((x, y) => x - y);
  let best = 0, low = 0, high = 0;
  for (const p of prices) {
    const v = Math.min(demand(p), supply(p));
    if (v > best) { best = v; low = high = p; } else if (v === best && v > 0) high = p;
  }
  if (best === 0) return none;
  const price = Math.round((low + high) / 2);
  return {
    price, volume: best,
    bids: allocate(b.filter(o => o.price >= price).sort((x, y) => y.price - x.price), best),
    asks: allocate(a.filter(o => o.price <= price).sort((x, y) => x.price - y.price), best)
  };
}

/** Fills orders best price first; the marginal price level shares the rest pro rata (whole millicredits). */
function allocate(orders: Order[], volume: number): Map<string, number> {
  const out = new Map<string, number>();
  let left = volume;
  for (let i = 0; i < orders.length && left > 0;) {
    const level = orders.filter(o => o.price === orders[i]!.price);
    const want = level.reduce((s, o) => s + o.qty, 0);
    if (want <= left) { for (const o of level) out.set(o.id, o.qty); left -= want; }
    else {
      let given = 0;
      level.forEach(o => { const q = Math.floor(o.qty * left / want); out.set(o.id, q); given += q; });
      for (const o of level) { if (given >= left) break; if (out.get(o.id)! < o.qty) { out.set(o.id, out.get(o.id)! + 1); given++; } }
      left = 0;
    }
    i += level.length;
  }
  return out;
}

/** Nano-dollars for `milli` millicredits at `price` µUSD per reference hour (rounded down). */
export const amountNano = (milli: number, price: number) => Math.floor(milli * price * 1000 / HOUR_MILLI);

/** How many times each task runs: verification.crowd for transcription, else 1. */
export const crowdFactor = (job: Pick<JobSpec, 'task'> & { verification?: Pick<JobSpec['verification'], 'crowd'> }) =>
  job.task === 'automatic-speech-recognition' ? Math.max(1, job.verification?.crowd ?? 1) : 1;

/**
 * A market: one task on one model, and one prompt when the model takes a fixed task prompt (Florence-2
 * captions and OCR differ a hundredfold in work per image, so they trade separately).
 */
export const marketId = (job: Pick<JobSpec, 'task' | 'model' | 'params'>) => {
  const prompt = job.params?.prompt;
  return `${job.task}@${job.model.sha256}${typeof prompt === 'string' ? `#${prompt}` : ''}`;
};

/**
 * µUSD per reference hour ⇄ USD per market unit of a model (e.g. per 1M tokens).
 * One market unit takes marketUnit / perSecond reference seconds (tokens are counted as characters / 5.2).
 */
export function unitSeconds(job: Pick<JobSpec, 'runtime' | 'task' | 'preset' | 'model' | 'params'> & { verification?: Pick<JobSpec['verification'], 'crowd'> }): number | null {
  const ref = referenceSpeed(job);
  if (!ref) return null;
  const u = workUnit(job);
  const inRefUnits = u.unit === 'token' ? u.marketUnit * CHARS_PER_TOKEN : u.marketUnit;
  // Crowd voting runs every task on `crowd` browsers: one unit of output takes that many times the work.
  return (inRefUnits / ref.perSecond) * crowdFactor(job);
}
export const perUnitFromHour = (microPerHour: number, seconds: number) => microPerHour / 1e6 * seconds / 3600;
export const hourFromPerUnit = (usdPerUnit: number, seconds: number) => Math.round(usdPerUnit * 1e6 * 3600 / seconds);

// ---- Receipts (SPEC §8): one per hour, bid and seller, signed by the platform with Ed25519 ----

/** One hour of sales between one bid and one seller (SPEC §8). The average price is amount ÷ work. */
export interface Receipt {
  v: 2;
  /** Start of the hour, Unix seconds. */
  hour: number;
  market: string;
  bid: string;
  buyer: string;
  seller: string;
  /** Accepted work, millicredits (thousandths of a reference second), each part paid at its auction's clearing price. */
  work: number;
  /** Paid by the buyer, nano-dollars. */
  amount: number;
  /** Platform fee, nano-dollars (the seller gets amount − fee). */
  fee: number;
}

/** The exact bytes that are signed: the receipt's fields in a fixed order. */
export function receiptBytes(r: Receipt): Uint8Array<ArrayBuffer> {
  const { v, hour, market, bid, buyer, seller, work, amount, fee } = r;
  return new TextEncoder().encode(JSON.stringify({ v, hour, market, bid, buyer, seller, work, amount, fee }));
}

const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

export async function signReceipt(r: Receipt, privateKey: CryptoKey): Promise<string> {
  return b64url(await crypto.subtle.sign('Ed25519', privateKey, receiptBytes(r)));
}

/** Checks a receipt against the platform's public key (JWK, as published at /v1/market/key). */
export async function verifyReceipt(r: Receipt, signature: string, publicKey: JsonWebKey | CryptoKey): Promise<boolean> {
  try {
    const key = 'type' in publicKey && (publicKey as CryptoKey).algorithm ? publicKey as CryptoKey
      : await crypto.subtle.importKey('jwk', publicKey as JsonWebKey, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, fromB64url(signature), receiptBytes(r));
  } catch { return false; }
}
