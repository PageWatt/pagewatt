// Transcription presets by language (SPEC §10.4).
// English: Moonshine (fast, English only), its own ladder and crowd. Every other language: multilingual
// whisper-small (303 MB on GPU, within the default 320 MB download budget), whisper-base (210 MB) for
// devices that cannot load small where base was measured usable (es, pt, ru; elsewhere it loops or
// writes another script, so weak devices skip the job), and whisper-large-v3-turbo (763 MB) only on devices measured fast
// enough (min_rate): on an integrated laptop GPU its first window did not finish in 6 minutes.
// Whisper is always told the language and the task.
// Any Whisper language code is accepted for a site's own traffic; only measured ones are sold on the market.

import { baseUsable, measuredLanguage, MEASURED_LANGUAGES, qualityLabel, sellable, transcriptMetric, WHISPER_LANGUAGES, whisperLanguage, type Alternate, type JobSpec } from '@pagewatt/spec';
import transcribeEn from '../../../packages/spec/examples/transcribe-moonshine-tiny.job.json';
import whisperSmall from '../../../packages/spec/examples/transcribe-whisper-small-fr.job.json';
import whisperBase from '../../../packages/spec/examples/transcribe-whisper-base.job.json';
import crowdEn from '../../../packages/spec/examples/transcribe-crowd-en.job.json';
import crowdMultilingual from '../../../packages/spec/examples/transcribe-crowd-fr.job.json';

export type TranscribeQuality = 'draft' | 'crowd';

/** Whisper's params for one language: forced language, transcription (never translation). */
const whisperParams = (code: string) => ({ chunk_length_s: 30, language: code, task: 'transcribe' });

/**
 * The turbo rung: only for a device whose measured busy rate on whisper-small is at least 1/3 of a
 * 30 s window per second (10 audio seconds per second), five times the reference laptop
 * (Iris Xe: whisper-small 0.61 audio s/s at a 30% cap, 2 busy). Not yet measured in a browser.
 */
export const TURBO_MIN_RATE = 1 / 3;
const SMALL = whisperSmall as unknown as JobSpec;
const turboRung = (code: string): Alternate => {
  const t = (crowdMultilingual as unknown as JobSpec).alternates!.find(a => a.model.id.includes('turbo'))!;
  return { model: structuredClone(t.model), params: whisperParams(code), weight: 1, min_rate: { sha256: SMALL.model.sha256, tasks_per_second: TURBO_MIN_RATE } };
};
/** whisper-base: weak devices only (ranked below small), and a third voice in crowds; only where measured usable. */
const baseRung = (code: string): Alternate => ({ model: structuredClone((whisperBase as unknown as JobSpec).model), params: whisperParams(code), weight: 0.2 });

/** The preset job for a language code and quality, or null if Whisper does not know the language. */
export function transcribePreset(language: unknown, quality: TranscribeQuality = 'draft'): JobSpec | null {
  const code = whisperLanguage(language);
  if (!code) return null;
  if (code === 'en') return structuredClone((quality === 'crowd' ? crowdEn : transcribeEn) as unknown as JobSpec);
  const spec = structuredClone((quality === 'crowd' ? crowdMultilingual : whisperSmall) as unknown as JobSpec);
  spec.name = quality === 'crowd' ? `transcribe-crowd-${code}` : `transcribe-whisper-small-${code}`;
  spec.params = whisperParams(code);
  // Ladder: turbo on fast devices, whisper-small (weight 0.48: ranked above base, below turbo), base on weak devices.
  spec.alternates = baseUsable(code) ? [turboRung(code), baseRung(code)] : [turboRung(code)];
  spec.verification = { ...spec.verification, main_weight: 0.48 };
  return spec;
}

/** A language's menu entry: name, measured quality (default model, turbo) or none. */
export function languageInfo(code: string) {
  const m = measuredLanguage(code);
  const metric = transcriptMetric(code);
  return {
    code, name: WHISPER_LANGUAGES[code] ?? code, metric,
    measured: !!m,
    ...(m ? { errorRate: m.small, turboErrorRate: m.turbo, quality: qualityLabel(m.small), turboQuality: qualityLabel(m.turbo) } : {})
  };
}

/** Measured languages first (menu order), then every other Whisper language by name: quality not measured yet. */
export function transcribeLanguages() {
  const measured = MEASURED_LANGUAGES.map(l => languageInfo(l.code));
  const others = Object.keys(WHISPER_LANGUAGES).filter(c => !measuredLanguage(c)).map(c => languageInfo(c))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { measured, others };
}

/**
 * Market presets: measured languages that are not "poor", with their quality in the label; the measured
 * model alone (no ladder). Poor languages (and unmeasured ones) run on a site's own traffic only.
 */
export function marketTranscribePresets(): Array<{ id: string; label: string; job: JobSpec }> {
  return MEASURED_LANGUAGES.filter(sellable).map(l => {
    const name = WHISPER_LANGUAGES[l.code]!;
    const metric = transcriptMetric(l.code).toUpperCase();
    const model = l.code === 'en' ? 'Moonshine tiny' : 'Whisper small';
    return {
      id: `transcribe-${l.code}`,
      label: `Transcription, ${name} audio (${model}; ${qualityLabel(l.small)}, ${(l.small * 100).toFixed(1)}% ${metric} on read speech)`,
      job: { ...transcribePreset(l.code, 'draft')!, alternates: undefined }
    };
  });
}
