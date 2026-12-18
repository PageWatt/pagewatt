import { describe, expect, it } from 'vitest';
import { audioSeconds, audioWindows, id3Size, mp3Info, parseAudioRef, taskPrice } from '../src/index.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// MPEG-1 layer III, 128 kbps, 44.1 kHz, stereo: 417-byte frames of 1152 samples.
const HEADER = [0xff, 0xfb, 0x90, 0x00];
function cbr(frames: number): Uint8Array {
  const out = new Uint8Array(frames * 417);
  for (let k = 0; k < frames; k++) out.set(HEADER, k * 417);
  return out;
}
function withXing(frames: number, totalFrames: number, toc: number[]): Uint8Array {
  const out = cbr(frames), x = 4 + 32;
  out.set([...'Xing'].map(c => c.charCodeAt(0)), x);
  out.set([0, 0, 0, 5], x + 4); // frames + TOC
  out.set([(totalFrames >>> 24) & 255, (totalFrames >>> 16) & 255, (totalFrames >>> 8) & 255, totalFrames & 255], x + 8);
  out.set(toc, x + 12);
  return out;
}

describe('MP3 windows', () => {
  it('reads a constant-bitrate duration and cuts byte ranges that cover the file', () => {
    const file = cbr(2000); // 2000 × 1152 / 44100 ≈ 52.2 s
    const info = mp3Info(file.subarray(0, 4096), 0, file.length)!;
    expect(info.duration).toBeCloseTo(52.2, 0);
    const w = audioWindows('https://a.example/ep.mp3', info.duration, 30, info);
    expect(w).toHaveLength(2);
    const [a, b] = w.map(parseAudioRef);
    expect(a).toMatchObject({ url: 'https://a.example/ep.mp3', start: 0, end: 30, bytes: [0, b!.bytes![0] - 1] });
    expect(b!.bytes![1]).toBeNull(); // the last window runs to the end of the file
    expect(audioSeconds(w[1]!)).toBeCloseTo(22.2, 0);
  });

  it('uses the Xing frame count and table of contents (VBR)', () => {
    const toc = Array.from({ length: 100 }, (_, k) => Math.min(255, Math.round(k * k / 39)));
    const file = withXing(50, 10_000, toc);
    const info = mp3Info(file, 0, 1_000_000)!;
    expect(info.duration).toBeCloseTo((10_000 * 1152) / 44100, 3);
    expect(info.toc).toHaveLength(100);
    const starts = audioWindows('u', info.duration, 30, info).map(w => parseAudioRef(w).bytes![0]);
    expect(starts[1]! / 1_000_000).toBeLessThan(30 / info.duration); // early windows are small in this TOC
  });

  it('skips an ID3 tag and refuses what is not MP3', () => {
    expect(id3Size(new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 2, 1]))).toBe(10 + 257);
    expect(id3Size(new Uint8Array(10))).toBe(0);
    expect(mp3Info(new TextEncoder().encode('OggS not an mp3 at all, just text'), 0, 1000)).toBeNull();
  });

  it('prices a window by its length', () => {
    const job = JSON.parse(readFileSync(join(import.meta.dirname, '../examples/transcribe-whisper-tiny-en.job.json'), 'utf8'));
    expect(taskPrice(job, 'https://a.example/x.mp3#t=0,24.3')).toBe(1000); // 24.3 audio s/s on the reference GPU
    expect(taskPrice(job, 'https://a.example/x.mp3')).toBe(Math.round(30 / 24.3 * 1000));
  });
});
