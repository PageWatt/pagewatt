// Transcribes the evaluation clips with one model on this computer's CPU (Node, transformers.js,
// the same runtime the browsers run) and saves each hypothesis for score.ts.
//
// Usage: node bench/eval/transcribe.ts <model-key> [--prompt] [--sets fr,en-calls,fleurs-*] [--per-set N] [--long]
//   --per-set N: only the first N clips of each set (large models on a CPU are slow).
//   model keys: see MODELS below. --prompt gives Whisper the clip's page context as a prompt.
// Data: bench/eval/data (python bench/eval/fetch_clips.py). Output: bench/eval/data/hyp/<key>[-prompt].json
// Resumable: clips already in the output file are skipped.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env, pipeline } from '@huggingface/transformers';

/** CPU threads per run (PAGEWATT_THREADS): several runs side by side must not fight over cores. */
const THREADS = Number(process.env.PAGEWATT_THREADS) || 4;
const DATA = join(dirname(fileURLToPath(import.meta.url)), 'data');

/** langs: the clip languages a model runs on; 'any' = every language (multilingual Whisper, told the language). */
interface ModelConf { id: string; dtype: Record<string, string>; langs: string[] | 'any'; whisper: boolean; multilingual: boolean }

/** The model ladder. Small models run with the dtypes of their GPU jobs; small and larger Whisper with 8-bit (their CPU build): their 4-bit encoders take minutes per clip on a CPU. */
export const MODELS: Record<string, ModelConf> = {
  'moonshine-tiny': { id: 'onnx-community/moonshine-tiny-ONNX', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' }, langs: ['en'], whisper: false, multilingual: false },
  'moonshine-base': { id: 'onnx-community/moonshine-base-ONNX', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' }, langs: ['en'], whisper: false, multilingual: false },
  'whisper-tiny.en': { id: 'onnx-community/whisper-tiny.en', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' }, langs: ['en'], whisper: true, multilingual: false },
  'whisper-base': { id: 'onnx-community/whisper-base', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' }, langs: 'any', whisper: true, multilingual: true },
  'whisper-base.en': { id: 'onnx-community/whisper-base.en', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' }, langs: ['en'], whisper: true, multilingual: false },
  'whisper-small.en': { id: 'onnx-community/whisper-small.en', dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' }, langs: ['en'], whisper: true, multilingual: false },
  'whisper-small': { id: 'onnx-community/whisper-small', dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' }, langs: 'any', whisper: true, multilingual: true },
  'whisper-medium': { id: 'onnx-community/whisper-medium-ONNX', dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' }, langs: 'any', whisper: true, multilingual: true },
  'whisper-turbo': { id: 'onnx-community/whisper-large-v3-turbo', dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' }, langs: 'any', whisper: true, multilingual: true }
};

/** lang: a Whisper language code (en, fr, zh, ja…). */
interface Clip { id: string; set: string; lang: string; seconds: number; reference: string; context: string }

/** Whisper's prompt window is 224 tokens; keep the last ~120 words of context. */
function promptText(context: string): string {
  let t = context.replace(/<[^>]*>/g, ' ');
  // LibriSpeech references are all capitals: a prompt in capitals makes Whisper answer in capitals.
  if (t === t.toUpperCase()) t = t.toLowerCase();
  return t.split(/\s+/).filter(Boolean).slice(-120).join(' ');
}

async function main() {
  const key = process.argv[2] ?? '';
  const usePrompt = process.argv.includes('--prompt');
  const at = process.argv.indexOf('--sets');
  const sets = at > 0 ? process.argv[at + 1]!.split(',') : null;
  const ps = process.argv.indexOf('--per-set');
  const perSet = ps > 0 ? Number(process.argv[ps + 1]) : Infinity;
  const conf = MODELS[key];
  if (!conf) throw new Error(`Unknown model "${key}". One of: ${Object.keys(MODELS).join(', ')}`);
  if (usePrompt && !conf.whisper) throw new Error('Only Whisper takes a prompt.');

  const clips: Clip[] = JSON.parse(await readFile(join(DATA, 'manifest.json'), 'utf8'));
  await mkdir(join(DATA, 'hyp'), { recursive: true });
  if (process.argv.includes('--long')) return long(conf, key, clips);
  const out = join(DATA, 'hyp', `${key}${usePrompt ? '-prompt' : ''}.json`);
  const done: Record<string, { text: string; ms: number }> = existsSync(out) ? JSON.parse(await readFile(out, 'utf8')) : {};

  env.allowLocalModels = false;
  const asr: any = await pipeline('automatic-speech-recognition', conf.id, { device: 'cpu', dtype: conf.dtype as any, session_options: { intraOpNumThreads: THREADS } } as any);
  const tok = asr.tokenizer;

  const seen = new Map<string, number>();
  for (const c of clips) {
    const nth = (seen.get(c.set) ?? 0) + 1; seen.set(c.set, nth);
    if (nth > perSet) continue;
    if ((conf.langs !== 'any' && !conf.langs.includes(c.lang)) || done[c.id] || (sets && !sets.some(s => (s.endsWith('*') ? c.set.startsWith(s.slice(0, -1)) : c.set === s)))) continue;
    const audio = new Float32Array((await readFile(join(DATA, `${c.id}.f32`))).buffer.slice(0));
    const opts: Record<string, unknown> = {};
    if (conf.whisper) {
      opts.chunk_length_s = 30;
      // Multilingual Whisper is always told the language (a code: en, fr, zh…) and the task, as the presets do.
      if (conf.multilingual) { opts.language = c.lang; opts.task = 'transcribe'; }
    } else {
      opts.max_new_tokens = Math.ceil(c.seconds * 6.5) + 10; // Moonshine's own guidance: ~6.5 tokens per second
    }
    if (usePrompt) {
      // <|startofprev|> prompt <|startoftranscript|> <|lang|> <|transcribe|> <|notimestamps|>
      const id = (t: string) => tok.model.tokens_to_ids.get(t) as number;
      const prompt = tok.encode(' ' + promptText(c.context), { add_special_tokens: false }) as number[];
      const init = [id('<|startoftranscript|>')];
      if (conf.multilingual) init.push(id(`<|${c.lang}|>`), id('<|transcribe|>'));
      init.push(id('<|notimestamps|>'));
      opts.decoder_input_ids = [id('<|startofprev|>'), ...prompt.slice(-200), ...init];
    }
    const t0 = performance.now();
    const r = await asr(audio, opts);
    let text: string = (r.text ?? '').trim();
    if (usePrompt) {
      // The decoded text starts with the prompt: drop it.
      const p = promptText(c.context).slice(-40).trim();
      const at = text.lastIndexOf(p);
      if (at >= 0) text = text.slice(at + p.length).trim();
    }
    done[c.id] = { text, ms: Math.round(performance.now() - t0) };
    console.log(c.id, done[c.id].ms, 'ms', text.slice(0, 70));
    await writeFile(out, JSON.stringify(done, null, 1));
  }
  await asr.dispose?.();
}

/**
 * Long-file test: the English LibriVox clips joined into one recording per set, cut into 30 s
 * windows the way the platform cuts files, (a) end to end with no overlap, (b) every 25 s so
 * windows overlap by 5 s. Saves each window's text; score.ts joins them.
 */
async function long(conf: ModelConf, key: string, clips: Clip[]) {
  // --timestamps: Whisper decodes with timestamp tokens, which lets it emit several segments per window.
  const timestamps = process.argv.includes('--timestamps');
  // --window N: window length in seconds (default 30, the platform's).
  const wi = process.argv.indexOf('--window');
  const WIN = wi > 0 ? Number(process.argv[wi + 1]) : 30;
  const asr: any = await pipeline('automatic-speech-recognition', conf.id, { device: 'cpu', dtype: conf.dtype as any, session_options: { intraOpNumThreads: THREADS } } as any);
  const out: Record<string, { reference: string; seconds: number; plain: string[]; overlap: string[] }> = {};
  for (const set of ['en-clean', 'en-other']) {
    const mine = clips.filter(c => c.set === set);
    const parts = await Promise.all(mine.map(async c => new Float32Array((await readFile(join(DATA, `${c.id}.f32`))).buffer.slice(0))));
    const audio = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0; for (const p of parts) { audio.set(p, o); o += p.length; }
    const run = async (step: number) => {
      const texts: string[] = [];
      for (let s = 0; s < audio.length; s += step * 16000) {
        const w = audio.subarray(s, s + WIN * 16000);
        const opts: Record<string, unknown> = conf.whisper ? { chunk_length_s: 30, ...(timestamps ? { return_timestamps: true } : {}) } : { max_new_tokens: Math.ceil((w.length / 16000) * 6.5) + 10 };
        texts.push(((await asr(w, opts)).text ?? '').trim());
        if (s + WIN * 16000 >= audio.length) break;
      }
      return texts;
    };
    out[set] = { reference: mine.map(c => c.reference).join(' '), seconds: audio.length / 16000, plain: await run(WIN), overlap: await run(WIN - 5) };
    console.log(set, out[set].plain.length, 'windows,', out[set].overlap.length, 'overlapping');
  }
  await writeFile(join(DATA, 'hyp', `long-${key}${timestamps ? '-timestamps' : ''}${WIN !== 30 ? `-${WIN}s` : ''}.json`), JSON.stringify(out, null, 1));
}

main().catch(e => { console.error(e); process.exit(1); });
