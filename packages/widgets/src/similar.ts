// "Find similar images" over an image-embed job's results (SPEC.md §10.2). No model needed in the
// reader's browser: the vectors were computed by contributors, so similar images are a lookup.
// Load the results with loadImageIndex (from the public results.jsonl) and call similarImages.

export interface ImageVector { url: string; page?: string; vector: number[] }

/** Reads an image-embed job's results.jsonl text: one {ref, output} line per image. */
export function parseImageIndex(jsonl: string, images?: Map<string, string>): ImageVector[] {
  const out: ImageVector[] = [];
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as { ref: string; output: unknown };
    if (!Array.isArray(r.output) || !r.output.every(x => typeof x === 'number')) continue;
    out.push({ url: images?.get(r.ref) ?? r.ref, page: r.ref, vector: r.output as number[] });
  }
  return out;
}

/** The k images closest to `url` (cosine similarity; vectors are already normalized), best first. */
export function similarImages(index: ImageVector[], url: string, k = 8): Array<{ url: string; page?: string; score: number }> {
  const me = index.find(x => x.url === url);
  if (!me) return [];
  return index.filter(x => x !== me)
    .map(x => ({ url: x.url, page: x.page, score: x.vector.reduce((s, v, i) => s + v * me.vector[i]!, 0) }))
    .sort((a, b) => b.score - a.score).slice(0, k);
}

/** Fetches a job's public results.jsonl from the platform. */
export async function loadImageIndex(site: string, job: string, api = 'https://api.pagewatt.com'): Promise<ImageVector[]> {
  const r = await fetch(`${api}/v1/sites/${encodeURIComponent(site)}/jobs/${encodeURIComponent(job)}/results.jsonl`);
  if (!r.ok) throw new Error(`results: HTTP ${r.status}`);
  return parseImageIndex(await r.text());
}
