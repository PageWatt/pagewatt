import { describe, expect, it } from 'vitest';
import { renderTranscript, transcriptFiles } from '../src/transcript.ts';

const A = 'https://x.example/ep1.mp3';
describe('transcript documents', () => {
  it('joins windows per file and times words', () => {
    const r = [
      { ref: `${A}#t=0,30`, output: 'Hello and welcome.' },
      { ref: `${A}#t=30,60`, output: 'Today we talk.' },
      { ref: 'https://x.example/ep2.mp3#t=0,30', output: 'Second file.' }
    ];
    const f = transcriptFiles(r);
    expect([...f.keys()]).toEqual([A, 'https://x.example/ep2.mp3']);
    expect(f.get(A)!.map(w => w.word).join(' ')).toBe('Hello and welcome. Today we talk.');
    expect(f.get(A)![3]!.start).toBe(30);
    expect(renderTranscript(r, 'text').body).toContain('Hello and welcome. Today we talk.');
    const vtt = renderTranscript(r, 'vtt', 'https://x.example/ep2.mp3').body;
    expect(vtt.startsWith('WEBVTT\n\n00:00:00.000 --> ')).toBe(true);
    expect(vtt).toContain('file.');
    expect(vtt).not.toContain('Hello');
  });

  it('marks unsure words of crowd-voted windows and keeps confidence in JSON', () => {
    const r = [{ ref: `${A}#t=0,30`, output: 'meet Jorindel', words: [['meet', 1], ['Jorindel', 0.34]] as Array<[string, number]> }];
    expect(renderTranscript(r, 'marked').body).toContain('meet [Jorindel?]');
    const j = JSON.parse(renderTranscript(r, 'json').body);
    expect(j.files[0].words[1]).toMatchObject({ word: 'Jorindel', confidence: 0.34, start: expect.any(Number) });
  });

  it('merges overlapping windows on agreed words', () => {
    const r = [
      { ref: `${A}#t=0,30`, output: 'we walked to the old mark' },
      { ref: `${A}#t=25,55`, output: 'the old market and bought bread' }
    ];
    expect(renderTranscript(r, 'text').body).toContain('we walked to the old market and bought bread');
    expect(renderTranscript(r, 'srt').body.startsWith('1\n00:00:00,000 --> ')).toBe(true);
  });
});
