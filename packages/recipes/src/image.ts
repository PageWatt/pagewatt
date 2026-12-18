// Image inputs (alt text, OCR, image embeddings). SPEC.md §10.2.
//
// The browser reads each image itself, once, with credentials omitted, and hands the decoded
// image to the runtime. An image that can't be read (no CORS, 404, not an image, too big) fails
// with "skipped: <reason>": the platform gives it up after a few tries instead of blaming the browser.

import { IMAGE_TYPES, MAX_IMAGE_BYTES, SKIPPED, florenceText, type JobSpec } from '@pagewatt/spec';

/** The parts of transformers.js used for images. */
export interface ImageRuntime {
  RawImage?: { fromBlob(blob: Blob): Promise<RawImageLike> };
  AutoProcessor?: { from_pretrained(id: string, options: Record<string, unknown>): Promise<ProcessorLike> };
  AutoModelForImageTextToText?: { from_pretrained(id: string, options: Record<string, unknown>): Promise<ModelLike> };
}
export interface RawImageLike { width: number; height: number; size?: [number, number] }
export interface ProcessorLike {
  (image: unknown, text?: unknown): Promise<Record<string, unknown>>;
  construct_prompts?(task: string): string[];
  batch_decode?(ids: unknown, options: Record<string, unknown>): string[];
  post_process_generation?(text: string, task: string, size: [number, number]): unknown;
}
export interface ModelLike {
  (inputs: Record<string, unknown>): Promise<Record<string, unknown>>;
  generate?(inputs: Record<string, unknown>): Promise<unknown>;
  dispose?(): Promise<unknown>;
}

const skip = (why: string) => new Error(SKIPPED + why);

/**
 * Downloads one public image and decodes it. `fetcher` is the sandbox's fetch (it lets through
 * only the URLs of the batch being run).
 */
export async function readImage(url: string, rt: ImageRuntime, fetcher: typeof fetch = fetch): Promise<RawImageLike> {
  if (!rt.RawImage) throw new Error('This runtime build cannot decode images.');
  let r: Response;
  try {
    r = await fetcher(url, { credentials: 'omit', mode: 'cors', referrerPolicy: 'no-referrer' });
  } catch {
    // Browsers report a CORS refusal as a plain network error.
    throw skip('the image server does not allow cross-origin reads (CORS) or is unreachable');
  }
  if (!r.ok) throw skip(`HTTP ${r.status}`);
  const type = r.headers.get('content-type') ?? '';
  if (type && !IMAGE_TYPES.test(type)) throw skip(`not a supported image (${type.split(';')[0]})`);
  if (Number(r.headers.get('content-length') ?? 0) > MAX_IMAGE_BYTES) throw skip(`larger than ${MAX_IMAGE_BYTES / 1e6} MB`);
  const blob = await r.blob();
  if (blob.size > MAX_IMAGE_BYTES) throw skip(`larger than ${MAX_IMAGE_BYTES / 1e6} MB`);
  try { return await rt.RawImage.fromBlob(blob); } catch { throw skip('the image could not be decoded'); }
}

export const l2normalize = (v: number[]) => {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n > 0 ? v.map(x => x / n) : v;
};

/** Florence-2 (task "image-text-to-text"): a processor and a model, called with a fixed task prompt. */
export async function loadImageTextToText(rt: ImageRuntime, job: JobSpec, options: Record<string, unknown>) {
  if (!rt.AutoProcessor || !rt.AutoModelForImageTextToText) throw new Error('This runtime build has no image-text-to-text models.');
  const { revision } = options;
  const [processor, model] = await Promise.all([
    rt.AutoProcessor.from_pretrained(job.model.id, { revision }),
    rt.AutoModelForImageTextToText.from_pretrained(job.model.id, options)
  ]);
  const params = job.params ?? {};
  const prompt = String(params.prompt);
  const gen = Object.fromEntries(Object.entries(params).filter(([k]) => k !== 'prompt'));
  return {
    async run(image: RawImageLike): Promise<string> {
      const prompts = processor.construct_prompts?.(prompt) ?? [prompt];
      const inputs = await processor(image, prompts);
      const ids = await model.generate!({ ...inputs, ...gen });
      const text = processor.batch_decode!(ids, { skip_special_tokens: false })[0] ?? '';
      const size = image.size ?? [image.width, image.height];
      const parsed = processor.post_process_generation ? processor.post_process_generation(text, prompt, size) : text;
      return florenceText(parsed, prompt);
    },
    dispose: async () => { await model.dispose?.(); }
  };
}

/** CLIP / SigLIP image embedding (params.embeds = "image_embeds"): the projected, normalized vector. */
export async function imageEmbeds(processor: ProcessorLike, model: ModelLike, image: RawImageLike): Promise<number[]> {
  const out = await model(await processor(image));
  const t = out.image_embeds as { tolist?: () => unknown } | undefined;
  const rows = t?.tolist?.();
  const row = Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0] : rows;
  if (!Array.isArray(row) || row.length === 0) throw new Error('The model returned no image_embeds.');
  return l2normalize(row.map(Number));
}
