// What one visit of compute is worth. Prices are per market work unit (SPEC.md §7.1).

import type { InputKind, PresetName } from '@pagewatt/spec';

export interface PricePreset { id: string; label: string; price: number; note: string }

/**
 * Reference prices for presets, checked December 2026. "realistic" is what a buyer could pay instead
 * (self-hosting on a rented data-center GPU); the market will clear near it, not at API list prices.
 */
export const PRICES: Record<PresetName, { realistic: string; presets: PricePreset[] }> = {
  embed: {
    realistic: 'selfhost',
    presets: [
      { id: 'selfhost', label: 'Self-hosted on a data-center GPU', price: 0.001, note: 'published A100 estimate' },
      { id: 'cheapapi', label: 'Cheapest small open model API', price: 0.005, note: 'BGE base on OpenRouter' },
      { id: 'premium', label: 'Premium API (OpenAI small)', price: 0.02, note: 'text-embedding-3-small list price' }
    ]
  },
  translate: {
    realistic: 'selfhost',
    presets: [
      { id: 'selfhost', label: 'Self-hosted open model (estimate)', price: 0.5, note: 'unsourced guess, midpoint of $0.05–$1' },
      { id: 'google', label: 'Google Cloud Translation', price: 20, note: 'NMT list price, far better quality' },
      { id: 'deepl', label: 'DeepL API Pro', price: 25, note: 'list price, far better quality' }
    ]
  },
  transcribe: {
    realistic: 'selfhost',
    presets: [
      { id: 'selfhost', label: 'Self-hosted Whisper on a rented GPU', price: 0.01, note: 'Runpod large-v3-turbo benchmark: $0.007–$0.02 per audio hour' },
      { id: 'hostedopen', label: 'Hosted open Whisper (Groq, deAPI)', price: 0.02, note: 'about $0.02 per audio hour' },
      { id: 'cheapapi', label: 'AssemblyAI Universal-2', price: 0.15, note: 'list price per audio hour' },
      { id: 'premium', label: 'OpenAI Whisper API', price: 0.36, note: '$0.006 per minute' }
    ]
  },
  // Per 1M characters of page text read (≈ 190k tokens), with a short answer per page. Estimates, Dec 2026.
  generate: {
    realistic: 'selfhost',
    presets: [
      { id: 'selfhost', label: 'Self-hosted small open model (estimate)', price: 0.01, note: 'unsourced guess: a 0.5–1.5B model on a rented GPU' },
      { id: 'cheapapi', label: 'Cheap hosted small model API', price: 0.03, note: 'about $0.10–0.15 per 1M input tokens, plus short outputs' },
      { id: 'premium', label: 'Mid-size frontier API', price: 0.5, note: 'about $2–3 per 1M input tokens; far better answers' }
    ]
  },
  // Image presets: prices per 1,000 images. Cloud list prices are approximate (check before quoting);
  // self-hosted figures are estimates from a rented GPU at about $1 an hour, not measurements.
  'alt-text': {
    realistic: 'selfhost',
    presets: [
      { id: 'selfhost', label: 'Self-hosted Florence-2 on a rented GPU', price: 0.05, note: 'estimate: ~6 images/s at $1/h' },
      { id: 'cloud', label: 'Cloud vision API captions', price: 1.5, note: 'approximate list price (Azure AI Vision caption)' }
    ]
  },
  ocr: {
    realistic: 'selfhost',
    presets: [
      { id: 'selfhost', label: 'Self-hosted OCR on a rented GPU', price: 0.1, note: 'estimate: ~3 pages/s at $1/h' },
      { id: 'cloud', label: 'Cloud OCR API', price: 1.5, note: 'approximate list price (Google Vision text detection, AWS Textract)' }
    ]
  },
  'image-embed': {
    realistic: 'selfhost',
    presets: [
      { id: 'selfhost', label: 'Self-hosted CLIP on a rented GPU', price: 0.002, note: 'estimate: ~150 images/s at $1/h' },
      { id: 'cloud', label: 'Cloud multimodal embeddings API', price: 0.1, note: 'approximate list price (Vertex AI multimodal embeddings)' }
    ]
  }
};

/** Plain tasks have no reference price: the bench asks for one per input kind. */
export const PLAIN_PRICE_KINDS: InputKind[] = ['text', 'audio', 'image'];

export interface VisitInputs {
  unitsPerSecond: number;
  /** How many units make one market work unit (from workUnit(job)). */
  marketUnit: number;
  /** USD per market work unit. */
  price: number;
  minutesPerVisit: number;
  /** USD per 1,000 ad impressions. */
  cpm: number;
}

export interface VisitValue {
  unitsPerVisit: number;
  valuePerVisit: number;
  adValue: number;
  /** valuePerVisit / adValue: 1 means one visit of compute is worth one ad impression. */
  vsAd: number;
}

export function visitValue(v: VisitInputs): VisitValue {
  const unitsPerVisit = v.unitsPerSecond * 60 * v.minutesPerVisit;
  const valuePerVisit = unitsPerVisit / v.marketUnit * v.price;
  const adValue = v.cpm / 1000;
  return { unitsPerVisit, valuePerVisit, adValue, vsAd: adValue > 0 ? valuePerVisit / adValue : NaN };
}

/**
 * How much of a visit's raw work is left once the model is loaded and verification is paid for.
 * The counterpart of the platform's rules (apps/platform/src/queue.ts):
 * - the first TRUST_AFTER accepted results of a browser on a site are each done a second time by another browser,
 *   and the first of them is a test task with a known answer;
 * - after that, a share of tasks is done twice, and a share of the results are test tasks.
 * A copy costs capacity to whichever browser makes it, so a task done twice counts for half a result each time.
 */
export const TRUST_AFTER = 20;
export interface UsefulInputs {
  minutesPerVisit: number; inputsPerSecond: number; loadSeconds: number;
  /** From the job's verification settings. */
  duplicateRate: number; knownAnswerRate: number;
  /** Results asked for each task (verification.crowd): a vote replaces the checks above. */
  crowd?: number;
  /** The browser already has TRUST_AFTER accepted results on this site. */
  trusted: boolean;
}
export function usefulVisit(v: UsefulInputs): { rawInputs: number; usefulInputs: number; /** useful / raw */ share: number } {
  const seconds = v.minutesPerVisit * 60;
  const rawInputs = v.inputsPerSecond * seconds;
  const done = v.inputsPerSecond * Math.max(0, seconds - v.loadSeconds);
  let usefulInputs: number;
  if ((v.crowd ?? 1) > 1) usefulInputs = done / v.crowd!;
  else {
    const fresh = v.trusted ? 0 : Math.min(done, TRUST_AFTER);
    usefulInputs = Math.max(0, fresh - 1) / 2 + (done - fresh) * (1 - v.knownAnswerRate) / (1 + v.duplicateRate);
  }
  return { rawInputs, usefulInputs, share: rawInputs > 0 ? usefulInputs / rawInputs : 0 };
}

/** "40%" under one ad, "3.2×" from one up. */
export function formatVsAd(ratio: number): string {
  if (!Number.isFinite(ratio)) return '—';
  if (ratio < 1) return `${Math.round(ratio * 100)}%`;
  return `${ratio < 10 ? ratio.toFixed(1) : Math.round(ratio)}×`;
}

export function formatMoney(n: number): string {
  if (!Number.isFinite(n)) return '—';
  return n >= 0.01 ? '$' + n.toFixed(3) : '$' + n.toPrecision(2);
}
