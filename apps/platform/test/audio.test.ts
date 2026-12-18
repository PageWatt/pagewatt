import { describe, expect, it } from 'vitest';
import { expandAudio } from '../src/audio.ts';

// A fake server holding one 2000-frame CBR MP3 (≈52 s) behind a 300-byte ID3 tag.
const id3 = new Uint8Array(300); id3.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 2, 34]); // size 290 + 10
const frames = new Uint8Array(2000 * 417); for (let k = 0; k < 2000; k++) frames.set([0xff, 0xfb, 0x90, 0x00], k * 417);
const file = new Uint8Array([...id3, ...frames]);
const server = (honorRanges: boolean) => (async (_url: string, init?: RequestInit) => {
  const m = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range') ?? '');
  if (!honorRanges || !m) return new Response(file, { status: 200, headers: { 'content-length': String(file.length) } });
  const [a, b] = [Number(m[1]), Math.min(Number(m[2]), file.length - 1)];
  return new Response(file.slice(a, b + 1), { status: 206, headers: { 'content-range': `bytes ${a}-${b}/${file.length}` } });
}) as typeof fetch;

describe('expandAudio', () => {
  it('cuts a long MP3 into 30 s windows with byte ranges', async () => {
    const out = await expandAudio([{ ref: 'ep1', input: 'https://a.example/ep1.mp3', title: 'Episode 1' }], 30, server(true));
    if ('errors' in out) throw new Error(out.errors.join());
    expect(out.inputs.map(i => i.ref)).toEqual(['ep1#t=0,30', 'ep1#t=30,52.13']);
    expect(out.inputs[0]!.input).toBe('https://a.example/ep1.mp3#t=0,30&bytes=300-480299');
    expect(out.inputs[1]).toMatchObject({ title: 'Episode 1' });
  });

  it('falls back to time windows when the server ignores ranges', async () => {
    const out = await expandAudio([{ ref: 'ep1', input: 'https://a.example/ep1.mp3' }], 30, server(false));
    if ('errors' in out) throw new Error(out.errors.join());
    expect(out.inputs.map(i => i.input)).toEqual(['https://a.example/ep1.mp3#t=0,30', 'https://a.example/ep1.mp3#t=30,52.13']);
  });

  it('keeps inputs that already name a window', async () => {
    const out = await expandAudio([{ ref: 'x', input: 'https://a.example/x.mp3#t=0,10' }], 30, server(true));
    expect(out).toEqual({ inputs: [{ ref: 'x', input: 'https://a.example/x.mp3#t=0,10' }] });
  });
});
