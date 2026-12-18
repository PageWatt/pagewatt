// Scores the saved hypotheses: single models, crowd consensus of k, consensus + page context,
// outlier detection and overlapping windows. Prints Markdown tables for bench/RESULTS.md.
// Usage: node bench/eval/score.ts   (after transcribe.ts for each model)
//
// WER here is corpus WER (all word errors of a set / all reference words), with the platform's
// normalizeWords. Earnings-22 and AMI references mark noises and hesitations ("<crosstalk>", "um");
// tags and filler words are removed from both sides before scoring, as Whisper's evaluation does.

import { readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeWords, consensus, outliers, mergeOverlap, contextVocabulary, correctWithContext, type Hypothesis } from '@pagewatt/spec';

/** EVAL_DATA: another data folder (manifest.json + hyp/), e.g. hypotheses post-processed for a side table. */
const DATA = process.env.EVAL_DATA || join(dirname(fileURLToPath(import.meta.url)), 'data');
/** lang: a Whisper language code. */
interface Clip { id: string; set: string; lang: string; seconds: number; reference: string; context: string }

const FILLERS = new Set(['um', 'uh', 'uhm', 'umm', 'hmm', 'mm', 'mhm', 'mmhmm', 'er', 'erm', 'ah', 'eh', 'euh', 'hm']);
// Spoken forms that are the same words (Whisper's English normalizer does the same).
const SAME: Record<string, string> = {
  gonna: 'going to', wanna: 'want to', gotta: 'got to', kinda: 'kind of', sorta: 'sort of', dunno: 'dont know',
  cause: 'because', cos: 'because', percent: '%', okay: 'ok', alright: 'all right', mr: 'mister', mrs: 'missus', dr: 'doctor'
};
const EN_ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const EN_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
function enNumber(n: number): string {
  if (n < 20) return EN_ONES[n]!;
  if (n < 100) return EN_TENS[Math.floor(n / 10)]! + (n % 10 ? ' ' + EN_ONES[n % 10] : '');
  if (n < 1000) return EN_ONES[Math.floor(n / 100)] + ' hundred' + (n % 100 ? ' ' + enNumber(n % 100) : '');
  if (n < 1e6) return enNumber(Math.floor(n / 1000)) + ' thousand' + (n % 1000 ? ' ' + enNumber(n % 1000) : '');
  return String(n);
}
const FR_ONES = ['zéro', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf', 'dix', 'onze', 'douze', 'treize', 'quatorze', 'quinze', 'seize'];
const FR_TENS = ['', 'dix', 'vingt', 'trente', 'quarante', 'cinquante', 'soixante'];
function frNumber(n: number): string {
  if (n <= 16) return FR_ONES[n]!;
  if (n < 20) return 'dix ' + FR_ONES[n - 10];
  if (n < 70) return FR_TENS[Math.floor(n / 10)]! + (n % 10 === 1 ? ' et un' : n % 10 ? ' ' + FR_ONES[n % 10] : '');
  if (n < 80) return 'soixante' + (n === 71 ? ' et onze' : ' ' + frNumber(n - 60));
  if (n < 100) return 'quatre vingt' + (n === 80 ? 's' : ' ' + frNumber(n - 80));
  if (n < 1000) { const h = Math.floor(n / 100), r = n % 100; return (h > 1 ? FR_ONES[h] + ' cent' : 'cent') + (r ? ' ' + frNumber(r) : h > 1 ? 's' : ''); }
  if (n < 1e6) { const k = Math.floor(n / 1000), r = n % 1000; return (k > 1 ? frNumber(k) + ' mille' : 'mille') + (r ? ' ' + frNumber(r) : ''); }
  return String(n);
}
/**
 * Scoring words. STRICT=1: the platform's normalizeWords only (how the M4 numbers were scored).
 * Default: also tags and fillers out, numbers as words, common spoken contractions, spelled letters joined.
 */
function words(s: string, lang = 'en'): string[] {
  // Other languages: the platform's normalizeWords only (Chinese and Japanese: one word per character, so this is CER).
  if (process.env.STRICT || (lang !== 'en' && lang !== 'fr')) return normalizeWords(s);
  let t = s.replace(/<[^>]*>/g, ' ').replace(/(\d),(\d{3})/g, '$1$2').replace(/(\d)\.(\d)/g, '$1 point $2').replace(/%/g, ' percent ');
  t = t.replace(/\d+/g, d => ' ' + (lang === 'fr' ? frNumber(Number(d)) : enNumber(Number(d))) + ' ');
  if (lang === 'fr') t = t.replace(/\bpoint\b/g, 'virgule');
  const out: string[] = [];
  let letters = false; // the last word is a run of spelled letters ("T. V." → "tv")
  for (const w of normalizeWords(t)) {
    if (FILLERS.has(w)) continue;
    const v = lang === 'en' ? SAME[w] ?? w : w;
    for (const x of v === '%' ? ['percent'] : v.split(' ')) {
      const single = x.length === 1 && x !== 'a' && x !== 'i' && /[a-z]/.test(x);
      if (single && letters) { out[out.length - 1] += x; continue; }
      out.push(x);
      letters = single;
    }
  }
  return out;
}
function edits(r: string[], h: string[]): number {
  let prev = Array.from({ length: h.length + 1 }, (_, j) => j);
  for (let i = 1; i <= r.length; i++) {
    const cur = [i];
    for (let j = 1; j <= h.length; j++) cur.push(Math.min(prev[j - 1]! + (r[i - 1] === h[j - 1] ? 0 : 1), prev[j]! + 1, cur[j - 1]! + 1));
    prev = cur;
  }
  return prev[h.length]!;
}
/** Corpus WER over clips, from one text per clip. */
function wer(clips: Clip[], text: (c: Clip) => string): number {
  let e = 0, n = 0;
  for (const c of clips) { const r = words(c.reference, c.lang); e += edits(r, words(text(c), c.lang)); n += r.length; }
  return e / n;
}
const pct = (x: number) => (x * 100).toFixed(1) + '%';

function* combos<T>(xs: T[], k: number, start = 0, acc: T[] = []): Generator<T[]> {
  if (acc.length === k) { yield acc; return; }
  for (let i = start; i < xs.length; i++) yield* combos(xs, k, i + 1, [...acc, xs[i]!]);
}

async function main() {
  const clips: Clip[] = JSON.parse(await readFile(join(DATA, 'manifest.json'), 'utf8'));
  const hyp: Record<string, Record<string, { text: string; ms: number }>> = {};
  for (const f of await readdir(join(DATA, 'hyp'))) {
    if (f.startsWith('long-')) continue;
    hyp[f.replace(/\.json$/, '')] = JSON.parse(await readFile(join(DATA, 'hyp', f), 'utf8'));
  }
  // FLEURS language sets have their own table (section 6); the sections below keep the English/French sets.
  if (process.argv.includes('--languages')) return languages(clips, hyp);
  const sets = [...new Set(clips.map(c => c.set))].filter(s => !s.startsWith('fleurs-'));
  const has = (m: string, cs: Clip[]) => cs.every(c => hyp[m]?.[c.id] !== undefined);
  const modelsFor = (cs: Clip[]) => Object.keys(hyp).filter(m => !m.endsWith('-prompt') && has(m, cs)).sort();

  // ---- 1. Single models ----
  console.log('\n### Single models (corpus WER)\n');
  console.log('| Model | ' + sets.join(' | ') + ' |');
  console.log('|---|' + sets.map(() => '---:|').join(''));
  for (const m of Object.keys(hyp).sort()) {
    const row = sets.map(s => { const cs = clips.filter(c => c.set === s); return has(m, cs) ? pct(wer(cs, c => hyp[m]![c.id]!.text)) : '—'; });
    console.log(`| ${m} | ${row.join(' | ')} |`);
  }

  // Weights for weighted votes: 1 − WER of the model on the OTHER sets of the same language
  // (never on the set being scored).
  const weights = new Map<string, number>();
  const weightOf = (m: string, set: string, lang: string) => {
    const key = `${m}|${set}|${lang}`;
    if (!weights.has(key)) weights.set(key, weightOf1(m, set, lang));
    return weights.get(key)!;
  };
  const weightOf1 = (m: string, set: string, lang: string) => {
    const cs = clips.filter(c => c.lang === lang && c.set !== set && hyp[m]?.[c.id]);
    if (!cs.length) return 0.5;
    const e = wer(cs, c => hyp[m]![c.id]!.text);
    // Relative weight: a model with half the errors counts twice (5% WER or better = 1). WEIGHTS=linear: 1 − WER.
    return process.env.WEIGHTS === 'linear' ? Math.max(0.05, 1 - e) : Math.min(1, Math.max(0.05, 0.05 / Math.max(e, 1e-3)));
  };

  // ---- 2. Consensus ----
  // Voters: every model, and the prompted runs as a "different setting" of the same model.
  // The full table goes to data/combos.md; here, a summary per set and k, plus the named crowds.
  const full: string[] = ['| Set | k | Voters | Best single in the group | Consensus | Weighted | + page context |', '|---|---:|---|---:|---:|---:|---:|'];
  console.log('\n### Crowd consensus (ROVER): every combination of k different voters\n');
  console.log('| Set | k | Groups | Weighted vote beats the group\'s best single model | Mean change vs best single | Best group | Its WER (best single in it) |');
  console.log('|---|---:|---:|---:|---:|---|---:|');
  const runGroup = (s: string, cs: Clip[], g: string[], weighted: boolean, ctx: boolean) => wer(cs, c => {
    const hs: Hypothesis[] = g.map(m => ({ text: hyp[m]![c.id]!.text, weight: weighted ? weightOf(m.replace(/-prompt$/, ''), s, c.lang) : 1 }));
    const vocab = ctx ? contextVocabulary(c.context) : undefined;
    const r = consensus(hs, vocab ? { vocabulary: new Set(vocab.names.keys()), vocabularyBoost: 0.05 } : {});
    return vocab ? correctWithContext(r.words, vocab).map(w => w.word).join(' ') : r.text;
  });
  const groupResults = new Map<string, { best: number; plain: number; weighted: number; ctx: number }>();
  for (const s of sets) {
    const cs = clips.filter(c => c.set === s);
    const ms = Object.keys(hyp).filter(m => has(m, cs)).sort();
    for (const k of [3, 5]) {
      if (ms.length < k) continue;
      let n = 0, wins = 0, delta = 0, top: { g: string[]; w: number; best: number } | null = null;
      for (const g of combos(ms, k)) {
        if (new Set(g.map(m => m.replace(/-prompt$/, ''))).size < 2) continue; // at least two different models
        const best = Math.min(...g.map(m => wer(cs, c => hyp[m]![c.id]!.text)));
        const r = { best, plain: runGroup(s, cs, g, false, false), weighted: runGroup(s, cs, g, true, false), ctx: runGroup(s, cs, g, true, true) };
        groupResults.set(`${s}|${g.join(',')}`, r);
        full.push(`| ${s} | ${k} | ${g.join(', ')} | ${pct(best)} | ${pct(r.plain)} | ${pct(r.weighted)} | ${pct(r.ctx)} |`);
        n++; if (r.weighted < best) wins++; delta += r.weighted - best;
        if (!top || r.weighted < top.w) top = { g, w: r.weighted, best };
      }
      if (n) console.log(`| ${s} | ${k} | ${n} | ${wins} of ${n} | ${(delta / n * 100 >= 0 ? '+' : '') + (delta / n * 100).toFixed(1)} pts | ${top!.g.join(', ')} | ${pct(top!.w)} (${pct(top!.best)}) |`);
    }
  }
  await writeFile(join(DATA, 'combos.md'), full.join('\n') + '\n');

  // The crowds the presets actually form: what a browser of each kind would run.
  const NAMED: Array<[string, string, string[]]> = [
    ['en', 'Small devices (≤ 210 MB): moonshine-tiny, whisper-tiny.en, whisper-base', ['moonshine-tiny', 'whisper-tiny.en', 'whisper-base']],
    ['en', 'Default budget (≤ 320 MB): moonshine-base, whisper-base.en, whisper-small.en', ['moonshine-base', 'whisper-base.en', 'whisper-small.en']],
    ['en', 'Mixed ladder: moonshine-base, whisper-small.en, whisper-turbo', ['moonshine-base', 'whisper-small.en', 'whisper-turbo']],
    ['en', 'Best three: moonshine-base, whisper-base.en, whisper-turbo', ['moonshine-base', 'whisper-base.en', 'whisper-turbo']],
    ['fr', 'whisper-small, whisper-small with page prompt, whisper-turbo', ['whisper-small', 'whisper-small-prompt', 'whisper-turbo']]
  ];
  console.log('\n### Named crowds (equal votes / weighted / weighted + page context)\n');
  console.log('| Crowd | Set | Best single in it | Vote | Weighted | + context |');
  console.log('|---|---|---:|---:|---:|---:|');
  for (const [lang, label, g] of NAMED) for (const s of sets) {
    const cs = clips.filter(c => c.set === s && c.lang === lang);
    if (!cs.length || !g.every(m => has(m, cs))) continue;
    const best = Math.min(...g.map(m => wer(cs, c => hyp[m]![c.id]!.text)));
    console.log(`| ${label} | ${s} | ${pct(best)} | ${pct(runGroup(s, cs, g, false, false))} | ${pct(runGroup(s, cs, g, true, false))} | ${pct(runGroup(s, cs, g, true, true))} |`);
  }

  // ---- Tiers, pooled over every clip of a language (what the docs quote) ----
  console.log('\n### Tiers (corpus WER over all clips of the language; LibriVox = clean + other)\n');
  console.log('| Tier | Lang | LibriVox | Calls | Meetings | All |');
  console.log('|---|---|---:|---:|---:|---:|');
  // Crowd tiers vote with the preset weights: 0.05 / WER of each model over all clips of the language.
  const allWeight = (m: string, lang: string) => Math.min(1, 0.05 / Math.max(1e-3, wer(clips.filter(c => c.lang === lang && hyp[m]?.[c.id]), c => hyp[m]![c.id]!.text)));
  const TIERS: Array<[string, 'en' | 'fr', string[], boolean]> = [
    ['Draft: moonshine-tiny', 'en', ['moonshine-tiny'], false],
    ['Draft+: moonshine-base', 'en', ['moonshine-base'], false],
    ['Ladder, default budget: whisper-small.en', 'en', ['whisper-small.en'], false],
    ['Ladder, large: whisper-turbo', 'en', ['whisper-turbo'], false],
    ['Crowd of 3, default budget', 'en', ['moonshine-base', 'whisper-base.en', 'whisper-small.en'], true],
    ['Crowd of 3 with turbo', 'en', ['moonshine-base', 'whisper-base.en', 'whisper-turbo'], true],
    ['Crowd of 3 with turbo, weighted', 'en', ['whisper-small.en', 'moonshine-base', 'whisper-turbo'], true],
    ['Draft: whisper-small', 'fr', ['whisper-small'], false],
    ['Ladder, large: whisper-turbo', 'fr', ['whisper-turbo'], false]
  ];
  for (const [label, lang, g, crowd] of TIERS) {
    const pick = (f: (c: Clip) => boolean) => clips.filter(c => c.lang === lang && f(c));
    const score = (cs: Clip[]) => !cs.length || !g.every(m => has(m, cs)) ? '—'
      : pct(crowd ? wer(cs, c => consensus(g.map(m => ({ text: hyp[m]![c.id]!.text, weight: allWeight(m, lang) }))).text) : wer(cs, c => hyp[g[0]!]![c.id]!.text));
    console.log(`| ${label} | ${lang} | ${score(pick(c => c.set.startsWith('en-clean') || c.set.startsWith('en-other') || c.set === 'fr'))} | ${score(pick(c => c.set === 'en-calls'))} | ${score(pick(c => c.set === 'en-meet'))} | ${score(pick(() => true))} |`);
  }

  console.log('\nPreset vote weights (0.05 / WER over all clips of the language): ' + JSON.stringify(Object.fromEntries(
    Object.keys(hyp).filter(m => !m.endsWith('-prompt')).flatMap(m => (['en', 'fr'] as const).filter(l => clips.some(c => c.lang === l && hyp[m]![c.id])).map(l => [`${m}/${l}`, Math.round(allWeight(m, l) * 100) / 100])))));

  // ---- 3. Page context on single models ----
  console.log('\n### Page context, single model\n');
  console.log('| Set | Model | Plain | Correction pass | Whisper prompt | Prompt + correction |');
  console.log('|---|---|---:|---:|---:|---:|');
  for (const s of sets) {
    const cs = clips.filter(c => c.set === s);
    for (const m of modelsFor(cs)) {
      const corr = (t: string, c: Clip) => correctWithContext(consensus([{ text: t }]).words.map(w => ({ ...w, confidence: 0 })), contextVocabulary(c.context)).map(w => w.word).join(' ');
      const p = hyp[`${m}-prompt`];
      const pr = p && has(`${m}-prompt`, cs);
      console.log(`| ${s} | ${m} | ${pct(wer(cs, c => hyp[m]![c.id]!.text))} | ${pct(wer(cs, c => corr(hyp[m]![c.id]!.text, c)))} | ${pr ? pct(wer(cs, c => p![c.id]!.text)) : '—'} | ${pr ? pct(wer(cs, c => corr(p![c.id]!.text, c))) : '—'} |`);
    }
  }

  // ---- 4. Verification: is a bad contributor caught? ----
  console.log('\n### Verification by consensus\n');
  let honest = 0, flaggedHonest = 0, cheats = 0, caught = 0, lazy = 0, caughtLazy = 0;
  for (const lang of ['en', 'fr'] as const) {
    const cs = clips.filter(c => c.lang === lang);
    const ms = modelsFor(cs);
    if (ms.length < 3) continue;
    for (const g of combos(ms, 3)) {
      cs.forEach((c, i) => {
        const hs = g.map(m => ({ text: hyp[m]![c.id]!.text }));
        honest += 3; flaggedHonest += outliers(consensus(hs)).length;
        // A cheater sends another clip's transcript; a lazy one sends the first half only.
        const other = cs[(i + 7) % cs.length]!;
        cheats++; if (outliers(consensus([...hs.slice(0, 2), { text: hyp[g[2]!]![other.id]!.text }, hs[2]!])).includes(2)) caught++;
        const half = hs[2]!.text.split(' '); lazy++;
        if (outliers(consensus([...hs.slice(0, 2), { text: half.slice(0, Math.ceil(half.length / 2)).join(' ') }, hs[2]!])).includes(2)) caughtLazy++;
      });
    }
  }
  console.log(`- Honest results wrongly flagged: ${flaggedHonest} of ${honest} (${pct(flaggedHonest / honest)})`);
  console.log(`- Wrong-clip transcript caught: ${caught} of ${cheats} (${pct(caught / cheats)})`);
  console.log(`- Half-done transcript caught: ${caughtLazy} of ${lazy} (${pct(caughtLazy / lazy)})`);

  // ---- 5. Overlapping windows ----
  console.log('\n### Long recordings: 30 s windows, end to end vs 5 s overlap\n');
  console.log('| Model | Set | Minutes | No overlap | 5 s overlap, merged |');
  console.log('|---|---|---:|---:|---:|');
  for (const f of await readdir(join(DATA, 'hyp'))) {
    if (!f.startsWith('long-')) continue;
    const L = JSON.parse(await readFile(join(DATA, 'hyp', f), 'utf8'));
    for (const [set, v] of Object.entries<any>(L)) {
      const r = words(v.reference);
      const merged = (v.overlap as string[]).reduce((a, b) => mergeOverlap(a, b, 5 / (Number(/-(\d+)s$/.exec(f.slice(0, -5))?.[1]) || 30)), '');
      console.log(`| ${f.slice(5, -5)} | ${set} | ${(v.seconds / 60).toFixed(1)} | ${pct(edits(r, words(v.plain.join(' '))) / r.length)} | ${pct(edits(r, words(merged)) / r.length)} |`);
    }
  }
  if (!existsSync(join(DATA, 'hyp'))) console.log('No hypotheses yet.');
}

/**
 * 6. Languages (node bench/eval/score.ts --languages): FLEURS read speech, up to 20 clips per language.
 * Corpus WER; for Chinese and Japanese the same count over characters (CER). Each model is scored on the
 * clips it transcribed (count in brackets); larger models ran on fewer clips (CPU time), so the table
 * also gives whisper-small on exactly the clips turbo ran, for a like-for-like comparison.
 * CPU speed: audio seconds per second of compute on this computer (8-bit builds, not a browser's GPU).
 */
function languages(clips: Clip[], hyp: Record<string, Record<string, { text: string; ms: number }>>) {
  const fleurs = clips.filter(c => c.set.startsWith('fleurs-'));
  const langs = [...new Set(fleurs.map(c => c.lang))];
  const models = ['moonshine-tiny', 'whisper-base', 'whisper-small', 'whisper-turbo'].filter(m => hyp[m]);
  console.log('\n### Languages (FLEURS test, corpus WER; CER for zh, ja; clips in brackets)\n');
  console.log('| Language | ' + models.join(' | ') + ' | whisper-small on turbo\'s clips |');
  console.log('|---|' + models.map(() => '---:|').join('') + '---:|');
  const speed: Record<string, [number, number]> = {};
  const out: Record<string, Record<string, number>> = {};
  const cell = (cs: Clip[], m: string) => (cs.length ? `${pct(wer(cs, c => hyp[m]![c.id]!.text))} (${cs.length})` : '—');
  for (const lang of langs) {
    const all = fleurs.filter(c => c.lang === lang);
    const row = models.map(m => {
      const cs = all.filter(c => hyp[m]![c.id]);
      if (!cs.length) return '—';
      (out[lang] ??= {})[m] = Math.round(wer(cs, c => hyp[m]![c.id]!.text) * 1000) / 1000;
      out[lang]![`n:${m}`] = cs.length;
      const sp = (speed[m] ??= [0, 0]); for (const c of cs) { sp[0] += c.seconds; sp[1] += hyp[m]![c.id]!.ms / 1000; }
      return cell(cs, m);
    });
    const both = all.filter(c => hyp['whisper-turbo']?.[c.id] && hyp['whisper-small']?.[c.id]);
    if (both.length) (out[lang] ??= {})['whisper-small@turbo'] = Math.round(wer(both, c => hyp['whisper-small']![c.id]!.text) * 1000) / 1000;
    console.log(`| ${lang}${lang === 'zh' || lang === 'ja' ? ' (CER)' : ''} | ${row.join(' | ')} | ${both.length ? cell(both, 'whisper-small') : '—'} |`);
  }
  console.log('\nCPU speed (audio s per compute s): ' + Object.entries(speed).map(([m, [a, t]]) => `${m} ${(a / t).toFixed(2)}`).join(', '));
  console.log('\n' + JSON.stringify(out));
}

main().catch(e => { console.error(e); process.exit(1); });
