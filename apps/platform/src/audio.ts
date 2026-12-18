// Long audio files become 30-second tasks when a transcription job is created (SPEC §4.3).
// For MP3 the platform reads only the file's header (two small range requests) to learn its
// duration and where each window starts, so each browser later downloads just its own window.

import { audioWindows, id3Size, mp3Info, type CreateJobRequest } from '@pagewatt/spec';

/** Longest file accepted (per input): 4 hours = 480 tasks of 30 s. */
export const MAX_AUDIO_SECONDS = 4 * 3600;
const UA = 'PageWatt-Collector/0.1 (+https://pagewatt.com)';

type Input = CreateJobRequest['inputs'][number];

async function range(url: string, from: number, to: number, fetcher: typeof fetch): Promise<{ bytes: Uint8Array; size: number | null; ranged: boolean }> {
  const r = await fetcher(url, { headers: { range: `bytes=${from}-${to}`, 'user-agent': UA }, redirect: 'follow' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const ranged = r.status === 206;
  const size = ranged ? Number(r.headers.get('content-range')?.split('/')[1]) || null : Number(r.headers.get('content-length')) || null;
  // Read only what was asked for, even from a server that ignores ranges.
  const reader = r.body!.getReader(), parts: Uint8Array[] = [];
  let got = 0;
  while (got < to - from + 1) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
  }
  await reader.cancel().catch(() => {});
  const bytes = new Uint8Array(got);
  let o = 0; for (const p of parts) { bytes.set(p, o); o += p.length; }
  return { bytes: ranged ? bytes : bytes.subarray(from, to + 1), size, ranged };
}

/**
 * Cuts each long input into windows of `max` seconds. Inputs that already name a window (#t=)
 * are kept. MP3s are measured from their header; other formats need `seconds` from the owner,
 * else they stay one task (fine for clips of up to `max` seconds).
 */
export async function expandAudio(inputs: Input[], max: number, fetcher: typeof fetch = fetch, overlap = 0): Promise<{ inputs: Input[] } | { errors: string[] }> {
  const out: Input[] = [], errors: string[] = [];
  for (const x of inputs) {
    if (x.input.includes('#')) { out.push(x); continue; }
    try {
      const head = await range(x.input, 0, 9, fetcher);
      if (!head.size) throw new Error(`${x.input}: the server doesn't say the file size`);
      const start = id3Size(head.bytes);
      const frames = await range(x.input, start, start + 8191, fetcher);
      const info = mp3Info(frames.bytes, start, head.size);
      const duration = info?.duration ?? x.seconds;
      if (!duration) { out.push(x); continue; }
      if (duration > MAX_AUDIO_SECONDS) { errors.push(`${x.input}: longer than ${MAX_AUDIO_SECONDS / 3600} hours`); continue; }
      // Byte ranges only when the server honors them; otherwise each browser reads the whole file.
      const windows = audioWindows(x.input, duration, max, info && head.ranged ? info : undefined, overlap);
      for (const w of windows) out.push({ ...x, ref: `${x.ref}${w.slice(w.indexOf('#'), w.indexOf('&') > 0 ? w.indexOf('&') : undefined)}`, input: w });
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  return errors.length ? { errors } : { inputs: out };
}
