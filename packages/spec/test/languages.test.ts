import { describe, expect, it } from 'vitest';
import {
  consensus, hasNoSpaceScript, joinWords, mergeOverlap, normalizeWords, outliers, qualityLabel, splitWords, toPlainText, toSrt, timeWords,
  transcriptMetric, whisperLanguage, wordErrorRate, sameResult, isRunaway, MEASURED_LANGUAGES, WHISPER_LANGUAGES
} from '../src/index.ts';

describe('transcription languages', () => {
  it('accepts every Whisper code, case and spaces ignored, and nothing else', () => {
    expect(Object.keys(WHISPER_LANGUAGES)).toHaveLength(99);
    for (const c of ['en', 'zh', 'hi', 'es', 'fr', 'ar', 'bn', 'pt', 'ru', 'ur', 'id', 'de', 'ja', 'pl', 'haw']) expect(whisperLanguage(c)).toBe(c);
    expect(whisperLanguage(' ZH ')).toBe('zh');
    for (const c of ['xx', 'french', '', 'toString', '__proto__', 42, null]) expect(whisperLanguage(c)).toBeNull();
  });
  it('lists the ten most spoken languages, German and Japanese as measured, each a Whisper code', () => {
    const codes = MEASURED_LANGUAGES.map(l => l.code);
    for (const c of ['en', 'zh', 'hi', 'es', 'fr', 'ar', 'bn', 'pt', 'ru', 'ur', 'id', 'de', 'ja']) expect(codes).toContain(c);
    for (const l of MEASURED_LANGUAGES) {
      expect(WHISPER_LANGUAGES[l.code]).toBeTruthy();
      expect(l.small).toBeGreaterThan(0); expect(l.turbo).toBeGreaterThan(0); expect(l.base).toBeGreaterThan(0);
    }
  });
  it('scores Chinese and Japanese by characters', () => {
    expect(transcriptMetric('zh')).toBe('cer');
    expect(transcriptMetric('ja')).toBe('cer');
    expect(transcriptMetric('ko')).toBe('wer');
    expect(qualityLabel(0.05)).toBe('good');
    expect(qualityLabel(0.15)).toBe('usable');
    expect(qualityLabel(0.3)).toBe('draft');
    expect(qualityLabel(0.5)).toBe('poor');
  });
});

describe('scripts without spaces', () => {
  it('normalizes Chinese and Japanese one character per word, keeps other scripts whole', () => {
    expect(normalizeWords('你好，世界。')).toEqual(['你', '好', '世', '界']);
    expect(normalizeWords('ビル群は1～3頭です')).toEqual(['ビ', 'ル', '群', 'は', '1', '3', '頭', 'で', 'す']);
    // Vowel signs (combining marks) stay inside Hindi and Bengali words.
    expect(normalizeWords('नमस्ते दुनिया')).toEqual(['नमस्ते', 'दुनिया']);
    expect(normalizeWords('আমি বাংলায় গান গাই')).toHaveLength(4);
    // Full-width forms and decomposed accents compare equal.
    expect(normalizeWords('ＡＢＣ２')).toEqual(['abc2']);
    expect(normalizeWords('cafe\u0301')).toEqual(normalizeWords('café'));
    expect(normalizeWords("Ask not — what your country's done!")).toEqual(['ask', 'not', 'what', 'your', 'countrys', 'done']);
  });
  it('error rate is per character for Chinese, so a duplicate check works', () => {
    expect(wordErrorRate('今天天气很好', '今天天气很好。')).toBe(0);
    expect(wordErrorRate('今天天气很好', '今天天汽很好')).toBeCloseTo(1 / 6);
    expect(sameResult('text', '香港的天际线由高楼组成，非常壮观。', '香港的天际线由高楼组成非常壮观', 0.1)).toBe(true);
    expect(sameResult('text', '香港的天际线由高楼组成，非常壮观。', '今天我们讨论经济问题和未来计划。', 0.1)).toBe(false);
    expect(hasNoSpaceScript('東京')).toBe(true);
    expect(hasNoSpaceScript('서울')).toBe(false);
  });
  it('splits and joins written words without adding spaces', () => {
    const t = '香港の地平線を描いて、「ビル群」は1～3頭です。PageWattです';
    expect(splitWords(t).slice(0, 4)).toEqual(['香', '港', 'の', '地']);
    expect(joinWords(splitWords(t))).toBe(t);
    expect(joinWords(splitWords('Hello, world. 你好'))).toBe('Hello, world.你好');
  });
  it('votes per character and writes the consensus without spaces', () => {
    const c = consensus([{ text: '今天天气很好。' }, { text: '今天天汽很好。' }, { text: '今天天气很好' }]);
    expect(c.text).toBe('今天天气很好。');
    expect(c.words.find(w => w.key === '气')!.confidence).toBeCloseTo(2 / 3, 2);
    expect(outliers(c)).toEqual([]);
    const cheat = consensus([{ text: '今天天气很好，我们去公园散步吧。' }, { text: '今天天气很好，我们去公园散步。' }, { text: '经济问题和未来的计划需要讨论' }, { text: '今天天气很好我们去公园散步吧' }]);
    expect(outliers(cheat)).toEqual([2]);
  });
  it('joins overlapping windows on agreed characters', () => {
    expect(mergeOverlap('我们今天讨论经济问题', '讨论经济问题和未来', 0.4)).toBe('我们今天讨论经济问题和未来');
    expect(mergeOverlap('one two three four', 'three four five six', 0.5)).toBe('one two three four five six');
  });
  it('subtitles and plain text keep Chinese unspaced', () => {
    const words = timeWords(consensus([{ text: '你好。世界' }]).words, 0, 4);
    expect(toPlainText(words)).toBe('你好。世界');
    expect(toSrt(words)).toContain('你好。\n');
  });
  it('still catches a Chinese transcript stuck in a loop', () => {
    expect(isRunaway('谢谢谢谢谢谢谢谢谢谢谢谢')).toBe(true);
    expect(isRunaway('今天天气很好，我们去公园散步吧。')).toBe(false);
  });
});
