// Scores the saved hypotheses: single models, crowd consensus of k, consensus + page context,
// outlier detection and overlapping windows. Prints Markdown tables for bench/RESULTS.md.
// Usage: node bench/eval/score.ts   (after transcribe.ts for each model)
//
// WER here is corpus WER (all word errors of a set / all reference words), with the platform's
// normalizeWords. Earnings-22 and AMI references mark noises and hesitations ("<crosstalk>", "um");
// tags and filler words are removed from both sides before scoring, as Whisper's evaluation does.

import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeWords, consensus, outliers, mergeOverlap, contextVocabulary, correctWithContext, type Hypothesis } from '@pagewatt/spec';

const DATA = join(dirname(fileURLToPath(import.meta.url)), 'data');
interface Clip { id: string; set: string; lang: 'en' | 'fr'; seconds: number; reference: string; context: string }

const FILLERS = new Set(['um', 'uh', 'uhm', 'umm', 'hmm', 'mm', 'mhm', 'mmhmm', 'er', 'erm', 'ah', 'eh', 'euh', 'hm']);
function words(s: string): string[] {
  return normalizeWords(s.replace(/<[^>]*>/g, ' ')).filter(w => !FILLERS.has(w));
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
  for (const c of clips) { const r = words(c.reference); e += edits(r, words(text(c))); n += r.length; }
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
  const sets = [...new Set(clips.map(c => c.set))];
  const has = (m: string, cs: Clip[]) => cs.every(c => hyp[m]?.[c.id] !== undefined);
  const modelsFor = (cs: Clip[]) => Object.keys(hyp).filter(m => !m.endsWith('-prompt') && has(m, cs)).sort();

  // ---- 1. Single models ----
  console.log('\n### Single models (corpus WER)\n');
  console.log('| Model | ' + sets.join(' | ') + ' | CPU s per audio s |');
  console.log('|---|' + sets.map(() => '---:|').join('') + '---:|');
  for (const m of Object.keys(hyp).sort()) {
    const row = sets.map(s => { const cs = clips.filter(c => c.set === s); return has(m, cs) ? pct(wer(cs, c => hyp[m]![c.id]!.text)) : '—'; });
    const done = clips.filter(c => hyp[m]![c.id]);
    const rtf = done.reduce((s, c) => s + hyp[m]![c.id]!.ms / 1000, 0) / done.reduce((s, c) => s + c.seconds, 0);
    console.log(`| ${m} | ${row.join(' | ')} | ${rtf.toFixed(2)} |`);
  }

  // Weights for weighted votes: 1 − WER of the model on the OTHER sets of the same language
  // (never on the set being scored).
  const weightOf = (m: string, set: string, lang: string) => {
    const cs = clips.filter(c => c.lang === lang && c.set !== set && hyp[m]?.[c.id]);
    return cs.length ? Math.max(0.05, 1 - wer(cs, c => hyp[m]![c.id]!.text)) : 0.8;
  };

  // ---- 2. Consensus ----
  console.log('\n### Crowd consensus (ROVER), every combination of k different models\n');
  console.log('| Set | k | Models | Best single in the group | Consensus | Consensus, weighted | + page context |');
  console.log('|---|---:|---|---:|---:|---:|---:|');
  for (const s of sets) {
    const cs = clips.filter(c => c.set === s);
    const ms = modelsFor(cs);
    for (const k of [2, 3, 4, 5]) {
      if (ms.length < k) continue;
      for (const g of combos(ms, k)) {
        const best = Math.min(...g.map(m => wer(cs, c => hyp[m]![c.id]!.text)));
        const run = (c: Clip, weighted: boolean, ctx: boolean) => {
          const hs: Hypothesis[] = g.map(m => ({ text: hyp[m]![c.id]!.text, weight: weighted ? weightOf(m, s, c.lang) : 1 }));
          const vocab = ctx ? contextVocabulary(c.context) : undefined;
          const r = consensus(hs, vocab ? { vocabulary: new Set(vocab.names.keys()), vocabularyBoost: 0.05 } : {});
          return vocab ? correctWithContext(r.words, vocab).map(w => w.word).join(' ') : r.text;
        };
        console.log(`| ${s} | ${k} | ${g.join(', ')} | ${pct(best)} | ${pct(wer(cs, c => run(c, false, false)))} | ${pct(wer(cs, c => run(c, true, false)))} | ${pct(wer(cs, c => run(c, true, true)))} |`);
      }
    }
  }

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
      const merged = (v.overlap as string[]).reduce((a, b) => mergeOverlap(a, b, 5 / 30), '');
      console.log(`| ${f.slice(5, -5)} | ${set} | ${(v.seconds / 60).toFixed(1)} | ${pct(edits(r, words(v.plain.join(' '))) / r.length)} | ${pct(edits(r, words(merged)) / r.length)} |`);
    }
  }
  if (!existsSync(join(DATA, 'hyp'))) console.log('No hypotheses yet.');
}

main().catch(e => { console.error(e); process.exit(1); });
