import { describe, it, expect } from 'vitest';
import {
  consensus, outliers, mergeOverlap, timeWords, tokenize,
  contextVocabulary, correctWithContext, toPlainText, toJsonTranscript, toSrt, toVtt, cues
} from '../src/index.ts';

describe('consensus', () => {
  it('returns a single hypothesis unchanged, fully confident', () => {
    const c = consensus([{ text: 'Hello, world.' }]);
    expect(c.text).toBe('Hello, world.');
    expect(c.words.every(w => w.confidence === 1)).toBe(true);
    expect(c.distance).toEqual([0]);
  });

  it('fixes a substitution by majority', () => {
    const c = consensus([{ text: 'the cat sat on the mat' }, { text: 'the cat sat on the hat' }, { text: 'the bat sat on the mat' }]);
    expect(c.text).toBe('the cat sat on the mat');
    expect(c.words[1]!.confidence).toBeCloseTo(2 / 3, 2);
    expect(c.words[1]!.alternatives.map(a => a.word)).toEqual(['bat']);
  });

  it('drops an insertion only one voter made, keeps a word only one voter missed', () => {
    const c = consensus([{ text: 'a very big dog' }, { text: 'a big dog' }, { text: 'a big big dog' }]);
    expect(c.text).toBe('a big dog');
    const d = consensus([{ text: 'one two three four' }, { text: 'one three four' }, { text: 'one two three four' }]);
    expect(d.text).toBe('one two three four');
  });

  it('compares words ignoring case and punctuation, writes the best-weighted form', () => {
    const c = consensus([{ text: 'Paris is nice.', weight: 0.5 }, { text: 'paris is nice', weight: 0.9 }, { text: 'PARIS, is nice', weight: 0.6 }]);
    expect(c.text).toBe('paris is nice');
    expect(c.words.every(w => w.confidence === 1)).toBe(true);
  });

  it('weights votes', () => {
    const c = consensus([{ text: 'red', weight: 0.9 }, { text: 'bed', weight: 0.3 }, { text: 'bed', weight: 0.3 }]);
    expect(c.text).toBe('red');
  });

  it('lets the page vocabulary break a near tie', () => {
    const hyps = [{ text: 'meet jorindel today' }, { text: 'meet jorindl today' }];
    expect(consensus(hyps).text).toBe('meet jorindel today'); // tie: medoid order
    expect(consensus([hyps[1]!, hyps[0]!], { vocabulary: new Set(['jorindel']), vocabularyBoost: 0.1 }).text).toBe('meet jorindel today');
  });

  it('detects an outlier contributor', () => {
    const good = 'it was the best of times it was the worst of times';
    const c = consensus([{ text: good }, { text: good.replace('worst', 'worse') }, { text: 'buy cheap pills now at our shop' }, { text: good }]);
    expect(c.text).toBe(good);
    expect(outliers(c)).toEqual([2]);
  });

  it('drops a word when no-word ties with it', () => {
    expect(consensus([{ text: 'a b' }, { text: 'a x b' }]).text).toBe('a b');
  });

  it('handles empty hypotheses', () => {
    expect(consensus([]).text).toBe('');
    expect(consensus([{ text: '' }, { text: 'hello' }, { text: '' }]).text).toBe('');
    expect(consensus([{ text: '' }, { text: 'hello' }, { text: 'hello' }]).text).toBe('hello');
  });

  it('does not depend on input order (beyond ties)', () => {
    const h = [{ text: 'the quick brown fox jumps' }, { text: 'a quick brown fox jumped' }, { text: 'the quick brow fox jumps over' }];
    const a = consensus(h).text, b = consensus([h[2]!, h[0]!, h[1]!]).text;
    expect(a).toBe('the quick brown fox jumps');
    expect(b).toBe(a);
  });

  it('tokenizes away pure punctuation', () => {
    expect(tokenize('well — yes').map(t => t.key)).toEqual(['well', 'yes']);
  });
});

describe('mergeOverlap', () => {
  it('cuts in the middle of the agreed words', () => {
    expect(mergeOverlap('one two three four five six', 'fiv six seven eight nine', 0.3)).toBe('one two three four five six seven eight nine');
    expect(mergeOverlap('alpha beta gamma delta', 'gamma delta epsilon zeta eta', 0.4)).toBe('alpha beta gamma delta epsilon zeta eta');
  });
  it('fixes a word cut at the edge', () => {
    expect(mergeOverlap('we went to the mark', 'went to the market today', 0.5)).toBe('we went to the market today');
  });
  it('falls back to duration when nothing agrees', () => {
    expect(mergeOverlap('a b c', 'x y z w', 0.5)).toBe('a b c z w');
    expect(mergeOverlap('', 'x y', 0.5)).toBe('x y');
  });
});

describe('context and formats', () => {
  const page = 'Jorinda and Jorindel. A tale by the Brothers Grimm. There was once an old castle.';
  it('extracts names and long words', () => {
    const v = contextVocabulary(page);
    expect(v.names.get('jorindel')).toBe('Jorindel');
    expect(v.names.has('grimm')).toBe(true);
    expect(v.names.has('there')).toBe(false);
    expect(v.words.has('there')).toBe(true);
    expect(contextVocabulary('JORINDA AND JORINDEL').names.size).toBe(0);
  });
  it('corrects an uncertain near-miss only', () => {
    const c = consensus([{ text: 'and jorindell went' }, { text: 'and jorindell went' }, { text: 'and yorindel went' }]);
    const v = contextVocabulary(page);
    const fixed = correctWithContext(c.words, v);
    expect(fixed.map(w => w.word).join(' ')).toBe('and Jorindel went');
    expect(fixed[1]!.corrected).toBe(true);
    const sure = consensus([{ text: 'and jorindell went' }]);
    expect(correctWithContext(sure.words, v)[1]!.word).toBe('jorindell');
  });
  it('writes text, JSON, SRT and VTT', () => {
    const c = consensus([{ text: 'Hello there. General Kenobi.' }, { text: 'Hello there. General Canobi.' }, { text: 'Hello there. General Kenobi.' }]);
    const w = timeWords(c.words, 10, 13);
    expect(toPlainText(w, { mark: true, threshold: 0.9 })).toBe('Hello there. General [Kenobi.?]');
    const j = toJsonTranscript(w);
    expect(j.words[0]!.start).toBe(10);
    expect(j.words[3]!.end).toBeCloseTo(13, 2);
    expect(j.words[3]!.alternatives).toEqual(['Canobi.']);
    expect(cues(w).length).toBe(2);
    expect(toSrt(w)).toMatch(/^1\n00:00:10,000 --> 00:00:11,\d{3}\nHello there\.\n/);
    expect(toVtt(w).startsWith('WEBVTT\n\n00:00:10.000 --> ')).toBe(true);
  });
});

describe('job spec: ladder and crowd', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { validateJob, checkModelHash, variants, unitSeconds, crowdFactor } = await import('../src/index.ts');
  const ex = (n: string) => JSON.parse(readFileSync(join(import.meta.dirname, '../examples', n + '.job.json'), 'utf8'));

  it('accepts the crowd presets and checks every model hash', async () => {
    for (const n of ['transcribe-crowd-en', 'transcribe-crowd-fr']) {
      const j = ex(n);
      expect(validateJob(j)).toEqual({ ok: true, errors: [] });
      expect(await checkModelHash(j)).toBe(true);
      j.alternates[0].model.files['config.json'] = 'f'.repeat(64);
      expect(await checkModelHash(j)).toBe(false);
    }
  });

  it('runs each alternate as its own job spec with its params', () => {
    const v = variants(ex('transcribe-crowd-en'));
    expect(v[0]!.index).toBe(0);
    expect(v.length).toBeGreaterThan(2);
    const turbo = v.find(x => x.job.model.id.includes('turbo'));
    if (turbo) expect(turbo.job.params?.language).toBe('english');
  });

  it('refuses crowd on other tasks and bad alternates', () => {
    const e = ex('embed-minilm'); e.verification.crowd = 3;
    expect(validateJob(e).errors.join()).toMatch(/only for automatic-speech-recognition/);
    const t = ex('transcribe-moonshine-tiny'); t.alternates = [{ model: { id: 'x' } }];
    expect(validateJob(t).ok).toBe(false);
  });

  it('prices a crowd job at crowd × the work', () => {
    const one = ex('transcribe-moonshine-tiny'), three = ex('transcribe-crowd-en');
    expect(crowdFactor(three)).toBe(3);
    expect(unitSeconds(three)).toBeCloseTo(3 * unitSeconds(one)!, 6);
  });
});

describe('overlapping audio windows', async () => {
  const { audioWindows } = await import('../src/index.ts');
  it('starts a window every max − overlap seconds and covers the end once', () => {
    expect(audioWindows('https://x.example/a.mp3', 70, 30, undefined, 5)).toEqual([
      'https://x.example/a.mp3#t=0,30', 'https://x.example/a.mp3#t=25,55', 'https://x.example/a.mp3#t=50,70']);
    expect(audioWindows('https://x.example/a.mp3', 70, 30)).toHaveLength(3);
    expect(audioWindows('https://x.example/a.mp3', 30, 30, undefined, 5)).toHaveLength(1);
  });
});
