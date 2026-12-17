// Turns whatever a runtime returns into plain JSON that can be sent back to the platform:
// tensors become nested arrays, images become PNG data URLs, audio becomes a WAV data URL.

const TEXT_KEYS = ['text', 'translation_text', 'summary_text', 'generated_text'];

/** The text of a text-producing task's result, e.g. [{ translation_text: "…" }] → "…". */
export function textOf(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw) && raw.length > 0) return textOf(raw[0]);
  if (raw && typeof raw === 'object') {
    for (const k of TEXT_KEYS) {
      const v = (raw as Record<string, unknown>)[k];
      if (typeof v === 'string') return v.trim();
    }
  }
  throw new Error('The model returned no text.');
}

interface TensorLike { dims: number[]; tolist(): unknown }
interface ImageLike { width: number; height: number; channels: number; data: ArrayLike<number>; toBlob(type?: string): Promise<Blob> }

const isTensor = (x: any): x is TensorLike => x && Array.isArray(x.dims) && typeof x.tolist === 'function';
const isImage = (x: any): x is ImageLike =>
  x && typeof x.width === 'number' && typeof x.height === 'number' && typeof x.channels === 'number' && typeof x.toBlob === 'function';
const isAudio = (x: any): x is { audio: Float32Array; sampling_rate: number } =>
  x && x.audio instanceof Float32Array && typeof x.sampling_rate === 'number';

/** Converts runtime output to JSON-safe values. Numbers that aren't finite become null. */
export async function toJson(x: unknown): Promise<unknown> {
  if (x === null || x === undefined) return null;
  if (typeof x === 'number') return Number.isFinite(x) ? x : null;
  if (typeof x === 'bigint') return Number(x);
  if (typeof x === 'string' || typeof x === 'boolean') return x;
  if (isTensor(x)) return toJson(x.tolist());
  if (isImage(x)) return { type: 'image', width: x.width, height: x.height, png: await dataUrl(await x.toBlob('image/png')) };
  if (isAudio(x)) return { type: 'audio', sampling_rate: x.sampling_rate, wav: 'data:audio/wav;base64,' + base64(encodeWav(x.audio, x.sampling_rate)) };
  if (ArrayBuffer.isView(x)) return toJson(Array.from(x as unknown as ArrayLike<number>));
  if (Array.isArray(x)) return Promise.all(x.map(toJson));
  if (typeof x === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(x)) if (typeof v !== 'function') out[k] = await toJson(v);
    return out;
  }
  return null;
}

/** 16-bit PCM mono WAV. */
export function encodeWav(samples: Float32Array, rate: number): Uint8Array {
  const buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buf);
}

function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function dataUrl(blob: Blob): Promise<string> {
  return `data:${blob.type || 'application/octet-stream'};base64,` + base64(new Uint8Array(await blob.arrayBuffer()));
}
