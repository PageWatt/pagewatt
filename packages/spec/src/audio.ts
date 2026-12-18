// Long audio as small tasks (SPEC §4.3). A podcast episode becomes 30-second windows. For MP3
// (most podcasts), each window also names its byte range, so a browser downloads only its own
// 30 seconds: MP3 is a series of independent frames, and decoders resync at the next frame.
//
// A window is written as a media fragment on the file's URL:
//   https://site.example/ep1.mp3#t=30,60&bytes=480000-959999

export interface AudioRef { url: string; start?: number; end?: number; bytes?: [number, number | null] }

export function parseAudioRef(input: string): AudioRef {
  const hash = input.indexOf('#');
  if (hash < 0) return { url: input };
  const url = input.slice(0, hash), out: AudioRef = { url };
  for (const part of input.slice(hash + 1).split('&')) {
    const [k, v = ''] = part.split('=');
    const t = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(v);
    if (k === 't' && t) { out.start = Number(t[1]); out.end = Number(t[2]); }
    const b = /^(\d+)-(\d*)$/.exec(v);
    if (k === 'bytes' && b) out.bytes = [Number(b[1]), b[2] ? Number(b[2]) : null];
  }
  return out;
}

/** Seconds of audio a task covers, when its input says (a #t= window). */
export function audioSeconds(input: string): number | null {
  const r = parseAudioRef(input);
  return r.start !== undefined && r.end !== undefined ? Math.max(0, r.end - r.start) : null;
}

export interface Mp3Info {
  /** First byte of audio frames (after any ID3v2 tag). */
  audioStart: number;
  /** Total file size in bytes. */
  size: number;
  duration: number;
  /** Xing/Info table of contents: byte position (of 256) at each percent of the duration. */
  toc?: number[];
}

const BITRATES = {
  v1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  v2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
};
const RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** Size of an ID3v2 tag at the start of a file (0 if none), from its first 10 bytes. */
export function id3Size(head: Uint8Array): number {
  if (head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return 0;
  const size = ((head[6]! & 0x7f) << 21) | ((head[7]! & 0x7f) << 14) | ((head[8]! & 0x7f) << 7) | (head[9]! & 0x7f);
  return 10 + size + (head[5]! & 0x10 ? 10 : 0);
}

/**
 * Reads duration from the first MP3 frame. `bytes` are the file's bytes from `audioStart` on (a few KB
 * are enough). Uses the Xing/Info or VBRI frame count when present (VBR), else the bitrate (CBR).
 * Returns null if this isn't MPEG audio layer III.
 */
export function mp3Info(bytes: Uint8Array, audioStart: number, size: number): Mp3Info | null {
  let i = 0;
  while (i + 4 <= bytes.length && !(bytes[i] === 0xff && (bytes[i + 1]! & 0xe0) === 0xe0)) i++;
  if (i + 4 > bytes.length) return null;
  const b1 = bytes[i + 1]!, b2 = bytes[i + 2]!, b3 = bytes[i + 3]!;
  const version = (b1 >> 3) & 3, layer = (b1 >> 1) & 3;
  if (version === 1 || layer !== 1) return null; // reserved version, or not layer III
  const kbps = (version === 3 ? BITRATES.v1 : BITRATES.v2)[(b2 >> 4) & 15];
  const rate = RATES[version]?.[(b2 >> 2) & 3];
  if (!kbps || !rate) return null;
  const samples = version === 3 ? 1152 : 576;
  const mono = ((b3 >> 6) & 3) === 3;
  const start = audioStart + i, data = size - start;
  const at = (k: number) => i + k;
  const u32 = (k: number) => ((bytes[k]! << 24) | (bytes[k + 1]! << 16) | (bytes[k + 2]! << 8) | bytes[k + 3]!) >>> 0;
  const tag = (k: number) => String.fromCharCode(...bytes.slice(k, k + 4));

  const side = version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
  const x = at(4 + side);
  if (x + 8 <= bytes.length && (tag(x) === 'Xing' || tag(x) === 'Info')) {
    const flags = u32(x + 4);
    let k = x + 8, frames: number | null = null, toc: number[] | undefined;
    if (flags & 1) { frames = u32(k); k += 4; }
    if (flags & 2) k += 4;
    if (flags & 4 && k + 100 <= bytes.length) toc = Array.from(bytes.slice(k, k + 100));
    if (frames) return { audioStart: start, size, duration: (frames * samples) / rate, toc };
  }
  const v = at(4 + 32);
  if (v + 18 <= bytes.length && tag(v) === 'VBRI') {
    const frames = u32(v + 14);
    if (frames) return { audioStart: start, size, duration: (frames * samples) / rate };
  }
  return { audioStart: start, size, duration: (data * 8) / (kbps * 1000) };
}

/** Byte offset of a moment in an MP3 file (from the table of contents when there is one). */
function byteAt(info: Mp3Info, t: number): number {
  const data = info.size - info.audioStart;
  const f = Math.min(Math.max(t / info.duration, 0), 1);
  if (!info.toc) return info.audioStart + Math.round(f * data);
  const p = f * 100, k = Math.min(Math.floor(p), 99);
  const a = info.toc[k]!, b = k < 99 ? info.toc[k + 1]! : 256;
  return info.audioStart + Math.round(((a + (b - a) * (p - k)) / 256) * data);
}

/** Cuts a file into windows of at most `max` seconds. With MP3 info, each window has its byte range. */
export function audioWindows(url: string, duration: number, max: number, info?: Mp3Info, overlap = 0): string[] {
  // With overlap, windows start every (max − overlap) seconds; the transcript joins them on agreed words.
  const step = max - Math.min(Math.max(0, overlap), max / 2);
  const n = Math.max(1, Math.ceil((duration - (max - step)) / step - 1e-6)), out: string[] = [];
  const r = (x: number) => Math.round(x * 100) / 100;
  for (let k = 0; k < n; k++) {
    const s = k * step, e = Math.min(s + max, duration);
    let frag = `t=${r(s)},${r(e)}`;
    if (info) frag += `&bytes=${byteAt(info, s)}-${k === n - 1 ? '' : byteAt(info, e) - 1}`;
    out.push(`${url}#${frag}`);
  }
  return out;
}
