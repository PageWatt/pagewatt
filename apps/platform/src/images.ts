// Image presets on the platform (SPEC.md §10.2): creating image jobs and exporting alt text.
//
//   POST /v1/sites/:site/jobs/images    {preset, sitemap? | images?, name?, onlyMissingAlt?}   owner
//   GET  /v1/sites/:site/jobs/:id/alt-text                                                    public
//
// The platform never downloads the images: it reads the site's pages for <img> URLs, and each
// contributor's browser fetches its own images directly (CORS). See SPEC.md §10.2 for why.

import { isPublicUrl, type AltTextExport, type CreateJobRequest, type JobSpec } from '@pagewatt/spec';
import altShort from '../../../packages/spec/examples/alt-text-florence2.job.json';
import altDetailed from '../../../packages/spec/examples/alt-text-florence2-detailed.job.json';
import ocr from '../../../packages/spec/examples/ocr-florence2.job.json';
import imageEmbed from '../../../packages/spec/examples/image-embed-clip.job.json';

/** The image presets a site owner can start from. */
export const IMAGE_PRESETS: Record<string, JobSpec> = {
  'alt-text': altShort as unknown as JobSpec,
  'alt-text-detailed': altDetailed as unknown as JobSpec,
  ocr: ocr as unknown as JobSpec,
  'image-embed': imageEmbed as unknown as JobSpec
};

/** Most images in one explicit list. */
export const MAX_IMAGE_INPUTS = 5000;

export interface ImageJobRequest {
  preset?: string;
  name?: string;
  /** Read every page of this sitemap for <img> (default: https://<domain>/sitemap.xml). */
  sitemap?: string;
  /** Or an explicit list: the image URL and the public page that shows it. */
  images?: Array<{ image?: string; page?: string; title?: string }>;
  /** Sitemap jobs: only images with no alt attribute at all. Default true for alt text. */
  onlyMissingAlt?: boolean;
}

export type ImageJobPlan =
  | { kind: 'sitemap'; spec: JobSpec; sitemap: string; onlyMissingAlt: boolean }
  | { kind: 'list'; job: CreateJobRequest }
  | { error: string };

/** Turns an owner's request into a job: the preset's pinned spec with this site's source. */
export function planImageJob(r: ImageJobRequest, domain: string): ImageJobPlan {
  const base = IMAGE_PRESETS[r.preset ?? ''];
  if (!base) return { error: `preset: one of ${Object.keys(IMAGE_PRESETS).join(', ')}` };
  const spec = structuredClone(base);
  spec.name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 60) || base.name : base.name;
  spec.modes = ['own'];
  if (Array.isArray(r.images) && r.images.length) {
    if (r.images.length > MAX_IMAGE_INPUTS) return { error: `images: at most ${MAX_IMAGE_INPUTS}` };
    const urls = r.images.map(x => String(x?.image ?? ''));
    const bad = urls.findIndex(u => !isPublicUrl(u) || !u.startsWith('https:'));
    if (bad >= 0) return { error: `images[${bad}].image: a public https image URL` };
    spec.source = { type: 'urls', urls: urls.slice(0, 50), extract: 'image' };
    return { kind: 'list', job: { spec, inputs: r.images.map((x, k) => ({ ref: String(x.page || urls[k]), input: urls[k]!, title: x.title, url: x.page })) } };
  }
  const sitemap = r.sitemap ?? `https://${domain}/sitemap.xml`;
  if (!isPublicUrl(sitemap)) return { error: 'sitemap: a public https URL' };
  spec.source = { type: 'sitemap', url: sitemap, extract: 'images' };
  return { kind: 'sitemap', spec, sitemap, onlyMissingAlt: r.onlyMissingAlt ?? (spec.preset === 'alt-text') };
}

type Result = { seq: number; ref: string; output: unknown; verified: boolean };
type Source = { seq: number; input: string; meta: { title?: string; url?: string; alt?: string | null } };

/** Image URL → alt text (or OCR text), from a job's finished results. */
export function altTextExport(id: string, spec: JobSpec, results: Result[], sources: Source[], skipped: Array<{ input: string; reason: string }>, now = new Date()): AltTextExport {
  const src = new Map(sources.map(s => [s.seq, s]));
  const images: AltTextExport['images'] = {};
  for (const r of results) {
    const s = src.get(r.seq);
    if (!s || typeof r.output !== 'string') continue;
    images[s.input] = { alt: r.output, page: s.meta.url ?? r.ref, ...(s.meta.title ? { title: s.meta.title } : {}), previous: s.meta.alt ?? null, verified: r.verified };
  }
  const prompt = spec.params?.prompt;
  return {
    job: id,
    variant: spec.preset === 'ocr' ? 'ocr' : prompt === '<CAPTION>' ? 'short' : 'detailed',
    model: spec.model.id,
    generated: now.toISOString(),
    note: 'Machine-written drafts: review before publishing, and keep alt="" on decorative images. verified: two browsers agreed.',
    images,
    skipped: Object.fromEntries(skipped.map(s => [s.input, s.reason]))
  };
}
