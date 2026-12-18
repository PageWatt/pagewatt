// Transcription languages (SPEC.md §10.4, 18 Dec 2026).
// English runs on Moonshine (fast, English only). Every other language runs on multilingual Whisper,
// always told the language and the task (`language: <code>`, `task: "transcribe"`), never left to guess.
// Any language Whisper supports may be asked for by its code; only measured languages have a quality
// figure and are sold on the market (bench/RESULTS.md, "Languages").

/** Every language the multilingual Whisper models accept, by code (as transformers.js 3 lists them). */
export const WHISPER_LANGUAGES: Readonly<Record<string, string>> = {
  en: 'English', zh: 'Chinese', de: 'German', es: 'Spanish', ru: 'Russian', ko: 'Korean', fr: 'French', ja: 'Japanese',
  pt: 'Portuguese', tr: 'Turkish', pl: 'Polish', ca: 'Catalan', nl: 'Dutch', ar: 'Arabic', sv: 'Swedish', it: 'Italian',
  id: 'Indonesian', hi: 'Hindi', fi: 'Finnish', vi: 'Vietnamese', he: 'Hebrew', uk: 'Ukrainian', el: 'Greek', ms: 'Malay',
  cs: 'Czech', ro: 'Romanian', da: 'Danish', hu: 'Hungarian', ta: 'Tamil', no: 'Norwegian', th: 'Thai', ur: 'Urdu',
  hr: 'Croatian', bg: 'Bulgarian', lt: 'Lithuanian', la: 'Latin', mi: 'Maori', ml: 'Malayalam', cy: 'Welsh', sk: 'Slovak',
  te: 'Telugu', fa: 'Persian', lv: 'Latvian', bn: 'Bengali', sr: 'Serbian', az: 'Azerbaijani', sl: 'Slovenian', kn: 'Kannada',
  et: 'Estonian', mk: 'Macedonian', br: 'Breton', eu: 'Basque', is: 'Icelandic', hy: 'Armenian', ne: 'Nepali', mn: 'Mongolian',
  bs: 'Bosnian', kk: 'Kazakh', sq: 'Albanian', sw: 'Swahili', gl: 'Galician', mr: 'Marathi', pa: 'Punjabi', si: 'Sinhala',
  km: 'Khmer', sn: 'Shona', yo: 'Yoruba', so: 'Somali', af: 'Afrikaans', oc: 'Occitan', ka: 'Georgian', be: 'Belarusian',
  tg: 'Tajik', sd: 'Sindhi', gu: 'Gujarati', am: 'Amharic', yi: 'Yiddish', lo: 'Lao', uz: 'Uzbek', fo: 'Faroese',
  ht: 'Haitian Creole', ps: 'Pashto', tk: 'Turkmen', nn: 'Nynorsk', mt: 'Maltese', sa: 'Sanskrit', lb: 'Luxembourgish',
  my: 'Burmese', bo: 'Tibetan', tl: 'Tagalog', mg: 'Malagasy', as: 'Assamese', tt: 'Tatar', haw: 'Hawaiian', ln: 'Lingala',
  ha: 'Hausa', ba: 'Bashkir', jw: 'Javanese', su: 'Sundanese'
};

/** The language code if Whisper supports it (case and spaces ignored), else null. */
export function whisperLanguage(code: unknown): string | null {
  if (typeof code !== 'string') return null;
  const c = code.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(WHISPER_LANGUAGES, c) ? c : null;
}

/** Chinese and Japanese are written without spaces: their quality is a character error rate (CER). */
export function transcriptMetric(code: string): 'wer' | 'cer' {
  return code === 'zh' || code === 'ja' ? 'cer' : 'wer';
}

/** Plain quality words for an error rate (WER, or CER for Chinese / Japanese). */
export type QualityLabel = 'good' | 'usable' | 'draft' | 'poor';
export function qualityLabel(errorRate: number): QualityLabel {
  return errorRate < 0.1 ? 'good' : errorRate < 0.2 ? 'usable' : errorRate < 0.35 ? 'draft' : 'poor';
}

export interface MeasuredLanguage {
  code: string;
  /** Error rate of the default model (Moonshine tiny for English, whisper-small otherwise). */
  small: number;
  /** Error rate of whisper-large-v3-turbo, the fast-device rung (CPU-measured; browser speed not measured). */
  turbo: number;
  /** Error rate of multilingual whisper-base (weak-device rung only where it is usable, see baseUsable). */
  base: number;
  /** Clips scored for small, turbo, base (larger models ran on fewer clips: CPU time). */
  clips: [number, number, number];
}

/**
 * Measured on 18 Dec 2026: Google FLEURS test split (read Wikipedia sentences, CC BY 4.0), Node CPU,
 * 8-bit Whisper builds (bench/RESULTS.md, "Languages"). Corpus WER, CER for zh and ja. Read speech:
 * podcasts and calls score worse. Chinese is scored as written: whisper-small often writes traditional
 * characters for Mandarin (12.7% CER once converted to simplified). The order is the menu's: the ten
 * most spoken languages first, then German, Japanese and others.
 */
export const MEASURED_LANGUAGES: readonly MeasuredLanguage[] = [
  { code: 'en', small: 0.115, turbo: 0.034, base: 0.065, clips: [20, 10, 5] },
  { code: 'zh', small: 0.263, turbo: 0.056, base: 0.348, clips: [20, 10, 5] },
  { code: 'hi', small: 0.717, turbo: 0.359, base: 2.565, clips: [20, 5, 5] },
  { code: 'es', small: 0.06, turbo: 0.022, base: 0.087, clips: [20, 5, 5] },
  { code: 'fr', small: 0.163, turbo: 0.099, base: 0.322, clips: [20, 5, 5] },
  { code: 'ar', small: 0.308, turbo: 0.272, base: 0.556, clips: [20, 5, 5] },
  { code: 'bn', small: 1.107, turbo: 0.869, base: 1.084, clips: [20, 5, 5] },
  { code: 'pt', small: 0.086, turbo: 0.048, base: 0.19, clips: [20, 5, 5] },
  { code: 'ru', small: 0.116, turbo: 0.032, base: 0.181, clips: [20, 5, 5] },
  { code: 'ur', small: 0.371, turbo: 0.227, base: 0.492, clips: [20, 5, 5] },
  { code: 'id', small: 0.155, turbo: 0.1, base: 1.538, clips: [20, 5, 5] },
  { code: 'de', small: 0.065, turbo: 0.035, base: 0.243, clips: [12, 5, 5] },
  { code: 'ja', small: 0.118, turbo: 0.078, base: 0.341, clips: [20, 5, 5] },
  { code: 'it', small: 0.096, turbo: 0.028, base: 0.234, clips: [10, 5, 5] },
  { code: 'ko', small: 0.254, turbo: 0.197, base: 0.421, clips: [10, 5, 5] },
  { code: 'tr', small: 0.189, turbo: 0.122, base: 0.39, clips: [10, 5, 5] },
  { code: 'vi', small: 0.206, turbo: 0.097, base: 0.364, clips: [10, 5, 5] }
];

/** Markets sell measured languages that are not "poor"; poor ones run on a site's own traffic only. */
export function sellable(l: MeasuredLanguage): boolean {
  return qualityLabel(l.small) !== 'poor';
}

/** whisper-base is a weak-device rung only where it was measured usable (under 20%); elsewhere it does more harm than good. */
export function baseUsable(code: string): boolean {
  const m = measuredLanguage(code);
  return !!m && code !== 'en' && m.base < 0.2;
}

/** The measured entry for a code, if any. */
export function measuredLanguage(code: string): MeasuredLanguage | undefined {
  return MEASURED_LANGUAGES.find(l => l.code === code);
}
