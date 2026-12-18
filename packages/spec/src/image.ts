// Image presets (SPEC.md §10.2): alt text, OCR and image embeddings, on public images only.
//
// Inputs are public https image URLs. The contributor's browser fetches each image itself
// (credentials omitted), so the image's server must allow cross-origin reads (CORS). An image that
// can't be read is reported as "skipped: <reason>" and given up after a few tries; it never
// goes through the platform (no proxy, see SPEC.md §10.2).
//
// Verification metrics, measured in the bench (bench/RESULTS.md):
//   - OCR: character error rate between two results (default tolerance 0.15);
//   - captions: word-overlap distance (1 − Dice on content words), tolerance 0.35 short / 0.5 detailed;
//   - embeddings: 1 − cosine (default 0.05), as for text embeddings.

import type { JobSpec } from './index.ts';
import { normalizeWords } from './verify.ts';

/** Largest image a browser downloads for one task. */
export const MAX_IMAGE_BYTES = 10_000_000;
/** Most images taken from one page of a sitemap job. */
export const MAX_IMAGES_PER_PAGE = 50;
/** Images smaller than this (in either dimension, when the page says) are skipped: icons, spacers, trackers. */
export const MIN_IMAGE_SIDE = 48;
/** Image types the runtime decodes. */
export const IMAGE_TYPES = /^image\/(jpeg|png|webp|gif|bmp|avif)\b/i;

/** Florence-2 task prompts allowed per preset. Florence-2 takes only these fixed prompts, never free text. */
export const IMAGE_PROMPTS = {
  'alt-text': ['<CAPTION>', '<DETAILED_CAPTION>', '<MORE_DETAILED_CAPTION>'],
  ocr: ['<OCR>']
} as const;

/** Prefix of a task error that means "this input can't be read", not "this browser failed". */
export const SKIPPED = 'skipped: ';

/** Preset-specific checks on params, added to validateJob's errors. */
export function imagePresetProblems(j: Pick<JobSpec, 'preset' | 'params' | 'source'> & { task?: unknown }): string[] {
  const errors: string[] = [];
  const p = j.params ?? {};
  if (j.task === 'image-text-to-text' && (typeof p.prompt !== 'string' || p.prompt.length > 200)) errors.push('params.prompt: a string of at most 200 characters');
  if (j.preset === 'alt-text' || j.preset === 'ocr') {
    const allowed: readonly string[] = IMAGE_PROMPTS[j.preset];
    if (typeof p.prompt !== 'string' || !allowed.includes(p.prompt)) errors.push(`params.prompt: one of ${allowed.join(', ')} for the ${j.preset} preset`);
  }
  if (j.preset === 'image-embed' && p.embeds !== 'image_embeds') errors.push('params.embeds: must be "image_embeds" for the image-embed preset');
  if (p.embeds !== undefined && p.embeds !== 'image_embeds') errors.push('params.embeds: only "image_embeds"');
  return errors;
}

/** Character error rate: character edit distance ÷ reference length, on whitespace-normalized text. 0 is perfect. */
export function charErrorRate(reference: string, hypothesis: string): number {
  const norm = (s: string) => [...s.replace(/\s+/g, ' ').trim()];
  const r = norm(reference), h = norm(hypothesis);
  if (r.length === 0) return h.length === 0 ? 0 : 1;
  let prev = Array.from({ length: h.length + 1 }, (_, j) => j);
  for (let i = 1; i <= r.length; i++) {
    const cur = [i];
    for (let j = 1; j <= h.length; j++) cur.push(Math.min(prev[j - 1]! + (r[i - 1] === h[j - 1] ? 0 : 1), prev[j]! + 1, cur[j - 1]! + 1));
    prev = cur;
  }
  return prev[h.length]! / r.length;
}

const STOP = new Set(['a', 'an', 'the', 'of', 'in', 'on', 'and', 'with', 'is', 'are', 'to', 'at', 'it', 'this', 'that', 'image', 'picture', 'photo', 'shows', 'there']);

/**
 * Distance between two captions: 1 − Dice coefficient of their content words (0 = same words,
 * 1 = nothing in common). Cheap enough for a Worker; word order and stop words are ignored.
 */
export function captionDistance(a: string, b: string): number {
  const words = (s: string) => new Set(normalizeWords(s).filter(w => !STOP.has(w)));
  const x = words(a), y = words(b);
  if (x.size === 0 && y.size === 0) return 0;
  let common = 0; for (const w of x) if (y.has(w)) common++;
  return 1 - (2 * common) / (x.size + y.size);
}

/** Florence-2 echoes its task token in the answer ({ '<CAPTION>': '…' }). Plain text out. */
export function florenceText(parsed: unknown, prompt: string): string {
  const v = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[prompt] : parsed;
  return (typeof v === 'string' ? v : '').replace(/<\/?s>|<pad>/g, '').replace(/\s+/g, ' ').trim();
}

/** One image of a page, for sitemap image jobs. */
export interface PageImage { src: string; alt: string | null; width?: number; height?: number }

const attr = (tag: string, name: string) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
};

/**
 * Public images of an HTML page: <img src> (and the largest srcset candidate when there is no src),
 * resolved against the page URL. Only https URLs on public hosts; data:, blob: and tiny images are left out.
 * `decode` turns HTML entities in attributes into text.
 */
export function imagesOfPage(html: string, pageUrl: string, isPublic: (u: string) => boolean, decode: (s: string) => string = s => s): PageImage[] {
  const out: PageImage[] = [], seen = new Set<string>();
  for (const m of html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    let src = attr(tag, 'src') ?? attr(tag, 'data-src');
    if (!src || src.startsWith('data:')) {
      const set = attr(tag, 'srcset');
      src = set ? set.split(',').map(s => s.trim().split(/\s+/)[0]!).filter(Boolean).pop() ?? null : null;
    }
    if (!src) continue;
    let url: URL;
    try { url = new URL(decode(src.trim()), pageUrl); } catch { continue; }
    url.hash = '';
    const href = url.href;
    if (url.protocol !== 'https:' || !isPublic(href) || seen.has(href)) continue;
    const w = Number(attr(tag, 'width')), h = Number(attr(tag, 'height'));
    if ((w > 0 && w < MIN_IMAGE_SIDE) || (h > 0 && h < MIN_IMAGE_SIDE)) continue;
    if (/\.svg(\?|$)/i.test(url.pathname)) continue; // vector art: not decoded by the runtime
    seen.add(href);
    const alt = attr(tag, 'alt');
    out.push({ src: href, alt: alt === null ? null : decode(alt).trim(), ...(w > 0 ? { width: w } : {}), ...(h > 0 ? { height: h } : {}) });
    if (out.length >= MAX_IMAGES_PER_PAGE) break;
  }
  return out;
}

/**
 * The alt-text export (GET /v1/sites/:site/jobs/:id/alt-text): image URL → generated text, the first
 * page it was found on, and the alt attribute it had then (null: none). Unreadable images are listed
 * under skipped with the reason.
 */
export interface AltTextExport {
  job: string;
  variant: 'short' | 'detailed' | 'ocr';
  model: string;
  generated: string;
  note: string;
  images: Record<string, { alt: string; page: string; title?: string; previous: string | null; verified: boolean }>;
  skipped: Record<string, string>;
}
