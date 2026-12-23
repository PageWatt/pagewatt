# Benchmark results — 17 December 2026

Page: `bench/compute-bench.html` (open locally in Chrome; if file:// fails, run `python3 -m http.server`).

## Device

- Windows, Chrome 159, plugged in (98%)
- GPU: Intel Gen12LP (Iris Xe class, integrated), WebGPU available
- 12 CPU threads, 16 GB RAM

## Raw runs

| Job | Model | Backend | Cap | Batch | Load (s) | Passages/s | Throughput | Batch p50 |
|---|---|---|---|---|---|---|---|---|
| Embedding | Xenova/all-MiniLM-L6-v2 | GPU | 100% | 16 | 9.5 | 76.5 | 9,692 tok/s | 204 ms |
| Embedding | Xenova/all-MiniLM-L6-v2 | CPU | 100% | 16 | 2.5 | 12.85 | 1,624 tok/s | 1,280 ms |
| Embedding | Xenova/all-MiniLM-L6-v2 | GPU | 30% | 16 | 0.2 | 17.9 | 2,269 tok/s | 263 ms |
| Translation EN→FR | Xenova/opus-mt-en-fr | GPU | 30% | 16 | 36.8 | 2.16 | 296 chars/s | 2,095 ms |
| Translation EN→FR | Xenova/opus-mt-en-fr | CPU | 30% | 16 | 10.1 | 1.03 | 131 chars/s | 4,898 ms |

Observation: at 30% cap no noticeable impact; at 100% the GPU made no noise, the CPU did.

## Reference prices (checked December 2026)

- OpenAI text-embedding-3-small: $0.02 / 1M tokens (premium reference)
- Cheapest small open embedding model via API (BGE base, OpenRouter): ~$0.005 / 1M tokens
- Self-hosted embedding on an A100: ~$0.001 / 1M tokens (published estimate)
- Google Cloud Translation NMT: $20 / 1M characters (after the first 500k/month)
- DeepL API Pro: $25 / 1M characters + $5.49/month
- Ad value assumption: $2 CPM → $0.002 per impression

## Value per 3-minute visit (estimates)

| Job (cap) | Units per visit | Value range | vs one ad |
|---|---|---|---|
| Embedding GPU (100%) | ~1.74M tokens | $0.002 – $0.009 | ~1× – 4× |
| Embedding GPU (30%) | ~408k tokens | $0.0004 – $0.002 | ~20% – 100% |
| Translation GPU (30%) | ~53k chars | $0.003 – $0.05 (self-host guess $0.05–$1/1M chars) | ~1.3× – 27× |

The self-hosted translation price is an unsourced estimate; Google/DeepL prices are an upper bound
because their quality is far higher than opus-mt.

## Translation quality (opus-mt EN→FR), reviewed by a native French speaker

Verdict: **draft at best.**

| # | Issue | Severity |
|---|---|---|
| 1 | "s'ouvre" should be "ouvre" | minor |
| 2 | OK | — |
| 3 | "citing persistent inflation" became "ce qui a entraîné une inflation persistante" (cause/consequence reversed; should be "en raison d'une inflation persistante") | **dangerous** |
| 4 | OK | — |
| 5 | OK | — |
| 6 | Idiom translated literally ("des chats et des chiens"; should be "il pleut des cordes") | obvious |
| 7 | "présentations tardives" should be "soumissions tardives" | minor |
| 8 | OK | — |
| 9 | OK | — |
| 10 | "retries" left untranslated (should be "réessaie") | obvious |

Implications: translation must be a draft + human review flow; test a stronger model (NLLB-200)
before choosing translation as the second recipe.

---

# M1 job bench — 17 December 2026

Page: `bench/` (`pnpm bench`). Same laptop as above (Intel Gen12LP, shader-f16 available, 12 threads,
16 GB, Chrome 159, plugged in). Every job runs its pinned model revision (`packages/spec/examples/`) in a
Web Worker on transformers.js 3.8.1. All runs at the default **30% cap**, GPU (WebGPU).

## Runs (GPU, 30% cap)

| Job | Model | Download (GPU) | Load (s) | Batch p50 | Throughput |
|---|---|---|---|---|---|
| embed-minilm | all-MiniLM-L6-v2 | 90 MB | 1.3–9 | 264 ms | 2,153 tok/s (1,689 on a second run) |
| translate-opus-en-fr | opus-mt-en-fr | 429 MB | 1.3–38 | 2,066 ms | 320 chars/s (180 on a first, cold run) |
| transcribe-whisper-tiny-en | whisper-tiny.en | 122 MB | 10.8 | 3,692 ms (4 × 22 s) | 7.3 audio s/s |
| transcribe-moonshine-tiny | moonshine-tiny | 79 MB | 6.4 | 3,568 ms (4 × 22 s) | 6.9 audio s/s |
| transcribe-whisper-base | whisper-base (multilingual) | 209 MB | 19.9 | 10,077 ms (4 × 22 s) | 3.2 audio s/s |
| translate-nllb-en-fr | nllb-200-distilled-600M | 1,271 MB | — | — | **failed** (see below) |

**NLLB-200:** on the GPU (q4f16, 1.27 GB) the download completed, then ONNX Runtime aborted while
creating the second session (`Aborted()`, almost certainly out of memory). On the CPU (q8, 912 MB) it
loaded, but the first batch of 16 short sentences was still running after more than 4 minutes, so the
run was stopped: under ~10 chars/s even before the cap. **Not viable on contributor hardware.**

## Value per 3-minute visit (30% cap, $2 CPM → $0.002 per ad)

| Job | Units per visit | Realistic price | vs ad | Other prices |
|---|---|---|---|---|
| embed-minilm | 388k tokens | $0.00039 (self-host $0.001/1M) | **19%** | 97% at $0.005/1M (cheap API) |
| translate-opus-en-fr | 58k chars | $0.029 (self-host guess $0.50/1M, unsourced) | 14× | quality is draft-only, see below |
| transcribe-whisper-tiny-en | 1,314 audio s (22 min) | $0.0037 (self-host $0.01/h) | **1.8×** | 3.6× hosted Whisper; 27× AssemblyAI |
| transcribe-moonshine-tiny | 1,242 audio s (21 min) | $0.0034 | **1.7×** | 3.4× hosted Whisper; 26× AssemblyAI |
| transcribe-whisper-base | 576 audio s (10 min) | $0.0016 | **80%** | 1.6× hosted Whisper; 12× AssemblyAI |

Transcription prices (checked December 2026): self-hosted Whisper large-v3-turbo on rented GPUs
$0.007–$0.02 per audio hour (Runpod benchmark, Spheron); hosted open Whisper ~$0.02/h (Groq, deAPI);
AssemblyAI Universal-2 $0.15/h; OpenAI Whisper API $0.006/min.

## Quality

- **Transcription:** all three models: 0% word error rate on the 11 s JFK clip (only punctuation differs).
  The clip is famous and probably in the training data, so this proves the pipeline, not accuracy.
- **opus-mt (re-rated by hand):** 6 OK, 1 minor, **3 serious**: cause/consequence reversed (#3),
  idiom translated literally (#6), "retries" left in English (#10). Same output as the first bench, so
  pinning reproduces results. Still draft-only.

## Findings

1. **Transcription is the second recipe** (recommended). On the GPU at the default cap it's worth about
   **1.7–1.8× an ad at self-hosted prices**, with small models (79–122 MB). Tiny models are less
   accurate than the large-v3-turbo the realistic price assumes, so treat 1.8× as an upper bound at
   that price tier; hosted-API buyers would pay far more.
2. **Translation is postponed.** opus-mt is fast but makes serious errors in 3 of 10 sentences; NLLB,
   the quality fix, doesn't fit in a contributor's browser. Revisit with a smaller multilingual model
   or once the browser extension holds one shared model cache.
3. **Embedding is worth only ~19% of an ad at self-hosted prices** (97% at cheap-API prices). It stays
   the v0 recipe because it powers `<pagewatt-search>` for the site itself, but on its own it doesn't pay
   for an ad. Mixing in transcription work matters for the economics.
4. **Audio is not data-light.** A visit transcribes ~22 min of audio, about 5 MB at 32 kbps Opus
   (~10 MB as 64 kbps MP3) for the contributor to download. M2/M4 must fetch audio in small chunks,
   prefer compact codecs, and count the bytes in the meter.
5. **Whisper wastes work on short chunks:** it always processes 30 s windows, and the bench feeds 22 s
   chunks. Real tasks should be cut at ~30 s, which would raise Whisper's throughput by up to ~35%.
6. **Next quality check (M4):** word error rate on a non-famous public-domain recording (e.g. LibriVox),
   in English and French, before transcription ships as a recipe.

## Transcription quality, English and French (M4, 17 December 2026)

Word error rate (WER, lower is better) on recordings the models were not trained on: public-domain
LibriVox audiobook readings with exact human transcripts. English: 24 clips from LibriSpeech test-clean
(16) and test-other (8, harder speakers); French: 24 clips from Multilingual LibriSpeech test; 42
speakers in all, about 9 minutes. Clips spread across each test set. Node, CPU, transformers.js 3.8,
the pinned models and both dtype settings each job uses; scored with the platform's own `wordErrorRate`.

| Language | Model | GPU dtype (size) | WER GPU dtype | WER CPU q8 |
|---|---|---|---:|---:|
| EN | **moonshine-tiny** | fp32 encoder + q4 decoder (79 MB) | **9.9%** (clean 6.3, other 17.0) | 11.0% |
| EN | whisper-tiny.en | same (122 MB) | 13.6% | 13.2% |
| EN | whisper-base | same (209 MB) | 12.7% | 12.3% |
| FR | whisper-tiny | same | 35.9% | **124%** (loops) |
| FR | whisper-base | same (209 MB) | 36.5% (one loop) | 25.2% |
| FR | **whisper-small** | q4 encoder + q4 decoder (303 MB) | **11.5%** | 11.9% (253 MB) |
| FR | whisper-small | fp32 encoder + q4 decoder (586 MB) | 12.4% | — |

Long files, the way the platform cuts them (30-second windows, no overlap):
- Cutting at fixed 30 s marks, mid-word, costs little: Moonshine 9.9% → 11.6% on the English clips
  joined into one recording. 20 s windows: 12.5%.
- **MP3 byte ranges work.** The same recording as CBR and VBR MP3, split by byte ranges from the file
  header, each slice decoded on its own: VBR 12.3%. Durations read from the header within 0.1 s.
- A real LibriVox chapter (Grimm, "Jorinda and Jorindel", 7.5 min, 64 kbps MP3, 16 windows) through
  the platform's splitter and the executor: **9.3% WER** against the tale's page text, counting the
  spoken LibriVox intro and outro as errors.

Findings:
1. **Presets:** English = **moonshine-tiny** (best and smallest). French = **whisper-small**
   (q4/q4 on GPU, q8 on CPU); whisper-tiny and whisper-base are not usable in French.
2. **Whisper loops** (the same words repeated hundreds of times) on some clips, in both languages.
   The platform now rejects transcripts with a run of repeats (`isRunaway`: caught every loop here,
   no false alarm on 288 references). A task that fails 5 times is given up so its job can finish.
3. **Moonshine sometimes returns nothing** for a stretch of speech (3 windows of ~140 tried, at
   25–27 s or on one hard 13 s stretch). It is deterministic, so the executor now re-transcribes an
   empty result longer than 10 s as two halves (recursively); that recovered the lost text.
4. **8-bit builds can break a model in one language and not another:** whisper-tiny q8 is fine in
   English, garbage in French. Quality must be measured per (model, dtype, language).
5. Whisper small was over the 250 MB default download budget (303 MB GPU, 253 MB CPU); the default is now
   320 MB. Its speed in a browser is not measured yet: it needs a bench run on the GPU before it ships.
6. These are tiny models: 6–10% WER on clear reading, ~17–23% on harder speech. Good for search,
   captions drafts and accessibility starting points, not for verbatim publication without review.



After the switch to task-agnostic jobs, four plain tasks ran through the generic executor with real models:
sentiment (distilbert, correct on both samples), object detection (yolos-tiny: giraffes, cats' remotes),
captioning (vit-gpt2: "a herd of giraffes and zebras grazing in a field") and image classification.

**Finding: a valid, hash-pinned model can still return garbage.** MobileViT's 8-bit build (`q8`) labelled
a photo of cats "stove" and a savanna "window shade"; the full-precision build of the same model said
"tabby cat" and "cheetah / zebra". The example job now uses fp32 (23 MB). Consequence for the platform:
plain tasks run without a bench measurement, so **known-answer tasks (§6) must be computed by a trusted
reference run, not taken from the buyer**, and the first results of any new (task, model, dtype) should be
spot-checked before a job's output is published or paid for.

## Transcription quality: model ladder, crowd voting, page context (18 December 2026)

Question: can redundant browser compute make PageWatt's transcripts better than one small model's?
Harness in `bench/eval/` (`fetch_clips.py` downloads the clips, `transcribe.ts` runs a model,
`score.ts` prints every table below). Node, CPU, transformers.js 3.8.1, onnxruntime-node; each model
with the dtype its job pins (q8 on CPU for whisper-small/turbo). 144 clips, 20 minutes:

| Set | Clips | Minutes | Source | License |
|---|---:|---:|---|---|
| en-clean | 40 | 4.5 | LibriSpeech test-clean (LibriVox readings) | CC BY 4.0 |
| en-other | 24 | 2.5 | LibriSpeech test-other (harder speakers) | CC BY 4.0 |
| fr | 24 | 6.2 | Multilingual LibriSpeech French test | CC BY 4.0 |
| en-calls | 24 | 4.2 | Earnings-22 (earnings calls, accented, phone audio) | CC BY-SA 4.0 |
| en-meet | 32 | 2.6 | AMI meeting corpus, headset mix (spontaneous speech) | CC BY 4.0 |

Scoring: corpus WER after a shared normalizer (case, punctuation, numbers spelled out in EN/FR,
"gonna"→"going to", fillers and tags like `<unk>` removed). `STRICT=1` scores with the platform's own
`normalizeWords` instead (that is how the M4 table above was scored, on other clips; its 9.9% and 11.5%
are not comparable with these numbers). Page context for each clip = the reference transcripts of its
neighbours (same chapter, call or meeting), standing in for the page an episode is published on.

**Single models** (corpus WER):

| Model | Download (GPU) | en-clean | en-other | en-calls | en-meet | fr |
|---|---:|---:|---:|---:|---:|---:|
| moonshine-tiny (EN preset) | 79 MB | 5.9% | 13.5% | 26.3% | 17.5% | — |
| moonshine-base | 157 MB | 4.1% | 9.6% | 21.4% | **9.2%** | — |
| whisper-tiny.en | 123 MB | 7.7% | 14.5% | 18.9% | 19.8% | — |
| whisper-base | 210 MB | 7.0% | 10.6% | 20.4% | 15.8% | — |
| whisper-base.en | 210 MB | 4.1% | 9.4% | 16.1% | 20.3% | — |
| whisper-small.en | 303 MB | 2.2% | 9.1% | 17.4% | 15.6% | — |
| whisper-small (FR preset) | 303 MB | — | — | — | — | 10.4% |
| whisper-large-v3-turbo | 763 MB | 3.0% | **3.4%** | **13.9%** | 11.5% | **4.4%** |

**Tiers** (what a job gets, pooled over all clips of the language; LibriVox = clean + other):

| Tier | LibriVox EN | Calls EN | Meetings EN | All EN | FR |
|---|---:|---:|---:|---:|---:|
| Draft: moonshine-tiny / whisper-small | 8.5% | 26.3% | 17.5% | 15.6% | 10.4% |
| Ladder: moonshine-base | 6.0% | 21.4% | 9.2% | 11.2% | — |
| Ladder, default 320 MB budget: whisper-small.en | 4.6% | 17.4% | 15.6% | 10.6% | — |
| Ladder, large: whisper-large-v3-turbo | 3.2% | 13.9% | 11.5% | **8.0%** | **4.4%** |
| Crowd of 3, default budget (moonshine-base, whisper-base.en, whisper-small.en) | 4.6% | 14.2% | 15.4% | 9.7% | — |
| Crowd of 3 with turbo (moonshine-base, whisper-small.en, turbo), weighted | 3.9% | 13.3% | 12.2% | 8.3% | — |

**Crowd voting** (ROVER: align, weighted vote per word; every combination of 3 different models):

| Set | Groups of 3 | Consensus beats the group's best model | Mean change vs best model | Best group |
|---|---:|---:|---:|---|
| en-clean | 35 | 6 | +0.5 pts | 2.1% (best single 2.2%) |
| en-other | 35 | 16 | +0.7 pts | 4.9% (3.4%) |
| en-calls | 56 | **49** | **−1.7 pts** | **11.5% (13.9%)** |
| en-meet | 35 | 2 | +2.4 pts | 10.0% (9.2%) |
| fr (small, small + prompt, turbo) | 1 | 0 | +5.1 pts | 9.5% (4.4%) |

Vote weights from measured quality (0.05 / WER, capped at 1: moonshine-tiny 0.32, moonshine-base 0.45,
whisper-base.en 0.42, whisper-small.en 0.47, turbo 0.62 in English, 1 in French) change little among
comparable models (± 0.5 pts); weights were chosen leave-one-set-out to avoid tuning on the test set.

**Page context:** the proper-noun correction pass (`correctWithContext`: a word close to exactly one
capitalized name on the page, not itself a page word) changes 0 to −0.3 pts (calls only; never worse).
**Whisper prompting with page text is harmful:** whisper-base.en on calls 16.1% → 48.3%, whisper-small in
French 10.4% → 14.8% (the model continues the prompt or hallucinates from it). Not shipped.

**Verification** (crowd of 3 on short clips, 7,200 simulated votes): an honest result set aside as an
outlier 1.0% of the time; a transcript of the wrong clip caught 91.6%; a half-done transcript caught 80.0%.
Rule: distance to the consensus over 0.6 and over 3× the median, or length under 0.6 / over 1.7 times the
consensus (when it has 8+ words). Strikes only after 3 outliers that are over 20% of a browser's votes.

**Long recordings** (clips joined per set into one recording, cut the way the platform cuts audio):

| Model | Windows | en-clean, end to end | + 5 s overlap, merged | en-other, end to end | + 5 s overlap |
|---|---|---:|---:|---:|---:|
| moonshine-tiny | 30 s | 6.7% | **5.7%** | 17.7% | **13.2%** |
| whisper-base.en | 30 s | 42.9% | 47.3% | 41.0% | 16.1% |
| whisper-base.en | 15 s | 33.4% | 27.1% | 23.6% | 20.3% |
| whisper-base.en, timestamps on | 30 s | 22.7% | 23.8% | 35.1% | 27.3% |

Findings:
1. **The model ladder is the big lever.** A device that can take a larger model cuts errors far more
   than voting does: French 10.4% → 4.4% with turbo, English hard speech 13.5% → 3.4%. Draft (moonshine-tiny)
   15.6% over all English clips; default-budget ladder (whisper-small.en) 10.6%.
2. **Crowd voting helps on hard audio when the voters are comparable** (earnings calls: 49 of 56 groups
   beat their best member, the best by 2.4 pts; default-budget crowd 9.7% over all English vs 10.6% for its
   best member alone). It does not help on clean reading (+0.5) and hurts on meetings (+2.4: AMI references
   keep disfluencies verbatim, and the vote drops words only one model heard).
3. **A much stronger model must not be outvoted.** Three voters with turbo among them did worse than turbo
   alone (en-other 6.2% vs 3.4%; French 9.5% vs 4.4%). The French crowd preset therefore weights turbo 1
   and whisper-small 0.48: when turbo voted, it decides; otherwise the smalls vote.
4. **Crowd voting is a better check than duplicates**: it catches wrong and truncated transcripts while
   tolerating honest model differences, and gives every word a confidence.
5. **Whisper loses text on long continuous speech in fixed windows** (up to 40%+ WER where single clips
   give 4%: it stops early on a window). Shorter windows and timestamps help but do not fix it. Moonshine
   does not have the problem, and a 5 s overlap merged on agreed words improves it (13.2% vs 17.7% on
   en-other). **Open:** the French preset (whisper-small) needs a fix before long French podcasts are
   trusted (try VAD-based cuts at pauses, or `return_timestamps` with chunked long-form decoding).
6. Turbo's speed in a browser is not measured (763 MB, WebGPU only); neither are moonshine-base,
   whisper-base.en, whisper-small.en. Until the GPU bench measures them they have no reference speed,
   so they run for a site's own traffic but cannot be sold on the market.

## Transcription ladder in the browser (Iris Xe laptop, Chrome, WebGPU, 30% cap, 18 December 2026)

Measured on the reference laptop (Intel Iris Xe class integrated GPU), on the owner's machine:

| Model | Download | Load | Speed (audio s per s, 30% cap) | Busy (100%) |
|---|---:|---:|---:|---:|
| moonshine-base | 157 MB | 27 s | 1.95 | 6.5 |
| whisper-small.en | 303 MB | 54 s | 0.61 | 2.0 |
| whisper-large-v3-turbo | 727 MB downloaded in ~4 min | — | first 30 s window not finished after 6 min ("warming up") | unusable |

Consequences (built the same day):
- **Turbo is a fast-device rung** (`alternates[].min_rate`, SPEC §5): offered only to a browser whose
  measured busy rate on whisper-small is at least 1/3 window per second (10 audio s/s, 5× this laptop).
  A browser with no measurement runs whisper-small first. Turbo = discrete GPUs only, not yet measured
  in a browser.
- **Slow-task stop:** the runner stops a task that has not finished after 180 s of work (the lease
  length) and records that rate; the platform never gives a model to a browser whose recorded rate is
  under one task per lease.
- Multilingual default stays whisper-small; whisper-base (210 MB) is the rung for devices that cannot
  load small.

## Languages: Whisper beyond English and French (FLEURS, 18 December 2026)

Question: how good is each language PageWatt now offers? Harness as above (`bench/eval/`):
`python bench/eval/fetch_clips.py fleurs` streams the **Google FLEURS** test split
(huggingface.co/datasets/google/fleurs, CC BY 4.0; Conneau et al. 2022, "FLEURS: Few-shot Learning
Evaluation of Universal Representations of Speech") and keeps 20 distinct sentences per language (read
Wikipedia sentences, several speakers); `node bench/eval/transcribe.ts <model> --sets 'fleurs-*'
[--per-set N]`; `node bench/eval/score.ts --languages`. Node CPU (i7-1355U laptop, shared with other
work), transformers.js 3.8.1, 8-bit whisper-small / turbo, whisper-base fp32 encoder + q4 decoder.
Multilingual Whisper is always told the language (`language: <code>`, `task: "transcribe"`).
Scoring: corpus WER with the platform's `normalizeWords` (no number spelling outside EN/FR); Chinese and
Japanese are one token per character, so their figure is a CER. Clips per cell in brackets: CPU time
limited turbo and base to 5 to 10 clips, and whisper-small to 10 to 12 for de, it, ko, tr, vi. Treat the
5-clip figures as indications (±5 points).

| Language | Code | Default model | Default (clips) | whisper-small on turbo's clips | turbo, CPU (clips) | whisper-base, CPU (clips) | Label |
|---|---|---|---:|---:|---:|---:|---|
| English | en | moonshine-tiny | 11.5% (20) | 8.7% | 3.4% (10) | 6.5% (5) | usable |
| Chinese (Mandarin) | zh | whisper-small | 26.3% CER (20) | 27.8% | 5.6% (10) | 34.8% (5) | draft |
| Hindi | hi | whisper-small | 71.7% (20) | 64.1% | 35.9% (5) | 256.5% (5) | poor |
| Spanish | es | whisper-small | 6.0% (20) | 4.3% | 2.2% (5) | 8.7% (5) | good |
| French | fr | whisper-small | 16.3% (20) | 14.0% | 9.9% (5) | 32.2% (5) | usable |
| Arabic | ar | whisper-small | 30.8% (20) | 35.8% | 27.2% (5) | 55.6% (5) | draft |
| Bengali | bn | whisper-small | 110.7% (20) | 100.0% | 86.9% (5) | 108.4% (5) | poor |
| Portuguese | pt | whisper-small | 8.6% (20) | 6.8% | 4.8% (5) | 19.0% (5) | good |
| Russian | ru | whisper-small | 11.6% (20) | 11.7% | 3.2% (5) | 18.1% (5) | usable |
| Urdu | ur | whisper-small | 37.1% (20) | 34.3% | 22.7% (5) | 49.2% (5) | poor |
| Indonesian | id | whisper-small | 15.5% (20) | 15.0% | 10.0% (5) | 153.8% (5) | usable |
| German | de | whisper-small | 6.5% (12) | 7.8% | 3.5% (5) | 24.3% (5) | good |
| Japanese | ja | whisper-small | 11.8% CER (20) | 16.6% | 7.8% (5) | 34.1% (5) | usable |
| Italian | it | whisper-small | 9.6% (10) | 4.7% | 2.8% (5) | 23.4% (5) | good |
| Korean | ko | whisper-small | 25.4% (10) | 30.3% | 19.7% (5) | 42.1% (5) | draft |
| Turkish | tr | whisper-small | 18.9% (10) | 30.5% | 12.2% (5) | 39.0% (5) | usable |
| Vietnamese | vi | whisper-small | 20.6% (10) | 21.8% | 9.7% (5) | 36.4% (5) | draft |

"whisper-small on turbo's clips" is whisper-small scored on exactly the clips turbo ran (like for like).
For English the default is moonshine-tiny; the whisper columns there are the multilingual models.
CPU speed (audio s per compute s, this laptop): moonshine-tiny 8.6, whisper-base 2.5, whisper-small 0.59,
turbo 0.41.

Findings:
1. **whisper-small is good (< 10%) for Spanish, Portuguese, German, Italian; usable (< 20%) for English
   (Moonshine), French, Russian, Indonesian, Japanese, Turkish; a draft for Chinese, Arabic, Korean,
   Vietnamese; poor for Hindi (72%), Urdu (37%) and Bengali (111%: it writes Bengali speech in Latin or
   Devanagari letters).** Poor languages stay available for a site's own traffic, labeled poor, and are not
   sold on the market.
2. **Chinese:** whisper-small writes Mandarin in traditional characters in 11 of 20 clips, even with
   `language: "zh"`. Scored as written: 26.3% CER; after converting traditional to simplified
   (OpenCC t2s), 12.7%. Turbo wrote simplified in all 10 of its clips (5.6%). A conversion step would make zh "usable"; not
   built (it needs a character table in the browser or platform).
3. **whisper-base is not a safe fallback** outside a few languages: it loops or switches script (Hindi
   256%, Indonesian 154%, Bengali 108%). It is the weak-device rung only for es, pt, ru (under 20%).
4. **Turbo roughly halves the error rate** in every language (Russian 3.2% vs 11.7%, Italian 2.8% vs 4.7%,
   Turkish 12.2% vs 30.5% on the same clips), but it is a fast-GPU rung only (previous section).
5. FLEURS is read speech; FR on FLEURS (16.3%) is worse than on MLS audiobooks (10.4%). Expect podcasts
   and calls to be worse than this table.


## Plain tasks in the browser (GPU, 30% cap, 17 December 2026)

| Job | Download (GPU) | Load | Speed | Per 3-min visit | Quality (rated by hand) |
|---|---|---|---|---|---|
| sentiment-distilbert | 269 MB | 22.5 s | 7.2 texts/s (4,749 chars/s) | ~1,300 texts | 9 OK, 1 minor |
| classify-image-mobilevit (fp32) | 23 MB | 2.7 s | 3.4 images/s | ~610 images | 7 OK, 1 minor |
| alt-text-vit-gpt2 | 961 MB | 83.7 s | 0.2 images/s | ~39 images | 4 OK, 2 minor, 2 serious |
| detect-objects-yolos | 26 MB | 3.4 s | 0.08 images/s (14 s per 4 images) | ~15 images | 5 OK, 1 minor, 2 serious* |

*No detections for a butterfly and a house: neither is a class this model knows (COCO).

**What this means: work must be fractional and matched to each browser.** On one laptop, throughput
spans 40× between image tasks, and some models don't fit at all (NLLB) or eat most of a visit loading
(captions: 84 s). So the platform cuts every job into small tasks and leases each browser only as many
as it does in ~5 s, only for models within its download budget and memory class (`fitsDevice`,
`leaseSize` in `@pagewatt/spec`, SPEC §4.3). With this laptop's numbers: 32 images per lease for
MobileViT, 5 audio chunks for Whisper tiny, 1 image for YOLOS; NLLB and the 961 MB captioning build
are never sent to it (the 249 MB CPU captioning build is).

## Prompt over pages (preset `generate`): runtime choice (18 December 2026)

Device: Intel Iris Xe laptop (integrated GPU, shader-f16), Chrome, Windows. Same two tasks for every
build: a summary ("Summarize this web page in two plain sentences." + a 450-character page) and a
label classification of the same page (expected label: `science`). Greedy decoding (temperature 0).

| Runtime and build | Download | Load (first time) | Decode speed | Summary | Classification |
|---|---|---|---|---|---|
| transformers.js, `onnx-community/Qwen2.5-0.5B-Instruct` q4f16, WebGPU | 493 MB | — | — | **broken**: repetition loops and nonsense | — |
| same, with `repetition_penalty` 1.15 | 493 MB | — | — | **broken** | — |
| transformers.js, same model q4 (`onnx/model_q4.onnx`), WebGPU and Node CPU | 786 MB | — | ~3.7 tokens/s | correct, identical on GPU and CPU | — |
| **WebLLM 0.2.89, `mlc-ai/Qwen2.5-0.5B-Instruct-q4f16_1-MLC`** | 290 MB | 28 s | **13.7 tokens/s** | correct | `science`, correct, 0.6 s |
| **WebLLM 0.2.89, `mlc-ai/Qwen2.5-1.5B-Instruct-q4f16_1-MLC`** | 880 MB | 78 s | **6.9 tokens/s** | very good, 13 s | `science`, correct, 1.8 s |

`model_q4.onnx`: sha256 `09235a3b1c135cd04ef570e5053b5c079e028078a2cc5f76ba6a251e91bf3296`, 786,156,820 bytes.

What this means:

1. **The q4f16 ONNX build of a decoder LLM is not safe on this GPU.** The fault is in the numerics of
   that file on this GPU (16-bit activations), not in the prompt: the q4 file of the same model gives
   correct text. Broken output looks like ordinary text to the result checks, so it cannot be caught
   after the fact. `validateJob` now refuses transformers.js `text-generation` jobs in q4f16, and the
   model picker shows why (`Q4F16_LLM_PROBLEM` in `packages/spec/src/llm-runtimes.ts`). Encoder-decoder
   models (Florence-2, Whisper) are not concerned. SmolLM2-360M q4f16 was dropped from the examples
   for the same reason (same build type, not measured).
2. **The q4 ONNX build is correct but too heavy for a default** (786 MB, 3.7 tokens/s).
3. **WebLLM is the runtime of every prompt preset.** The MLC build of the same 0.5B model is smaller
   (290 MB) and 3.7× faster than the correct ONNX build. The examples (`generate-`, `classify-`,
   `extract-qwen2.5-0.5b`) run the 0.5B model and carry the 1.5B model as the upper rung of their model
   ladder: devices that fit it (download budget ≥ 880 MB, 8 GB memory class, shader-f16) run the 1.5B,
   every other GPU with shader-f16 runs the 0.5B. `generate-qwen2.5-1.5b` is the 1.5B alone.
4. **Duplicates compare within one model.** A duplicate check waits for a second result of the same
   rung (`variant_lock` in the platform queue). Text answers agree when their word error rate is at most
   0.25, or when they share their opening (at least 8 words and 30% of the shorter answer): greedy
   decoding writes the same tokens until the first one that flips between two GPUs.
5. **Prices** (`REFERENCE_SPEEDS` in `packages/spec/src/credits.ts`) are set from the decode speeds:
   1,780 characters/s for the 0.5B and 900 for the 1.5B (130 characters per generated token,
   `GENERATED_TOKEN_CHARS`, kept). A classified page is priced 0.9 s (0.5B) and 1.8 s (1.5B); measured
   0.6 s and 1.8 s.

Still to record in the bench (`pnpm bench`, jobs `generate-qwen2-5-0-5b`, `generate-qwen2-5-1-5b`,
`classify-qwen2-5-0-5b`, `extract-qwen2-5-0-5b`, GPU): prompt and output tokens/s at the 30% cap,
seconds per page, and the quality samples (labels: matches out of 6; JSON: refused answers;
summaries: OK / minor / serious).

## Image presets (alt text, OCR, image embeddings) — to measure

Added 18 December 2026, **not measured yet**. Run on the reference laptop (Iris Xe, Chrome or Edge):
`pnpm bench`, then for each of `alt-text-florence2`, `alt-text-florence2-detailed`, `ocr-florence2`,
`image-embed-clip`: one run on GPU and one on CPU at the 30% cap (batch 4), then "Check quality" and rate.

| Job | Model | Download (GPU / CPU) | Images/s (GPU 30%) | Images/s (CPU 30%) | Quality |
|---|---|---|---|---|---|
| alt-text-florence2 | Florence-2 base ft (q4 + 8-bit embeddings) | 219 MB / 279 MB | — | — | — / 8 OK |
| alt-text-florence2-detailed | same model | same | — | — | — / 8 OK |
| ocr-florence2 | same model | same | — | — | CER — (2 pages) |
| image-embed-clip | CLIP ViT-B/32 image tower, 8-bit | 92 MB / 92 MB | — | — | — / 8 sensible |

Questions the run answers: does Florence-2 load on the Iris Xe GPU with q4 graphs (if not, try
`vision_encoder: fp16` with shader-f16)? Is OCR of a full 1280-px book page usable (Florence-2 resizes
to 768 px; expect worse on small print)? Do GPU and CPU embeddings agree within cosine 0.05?
Value per visit follows from images/s × 180 s ÷ 1,000 × price (prices in `bench/src/value.ts`).

## Useful verified work per visit (21 December 2026)

The tables above multiply raw throughput by the length of a visit. This section deducts the time needed to load the
model and the cost of verification. It was added after a reader pointed out that raw speed can hide how much capacity
verification consumes. The figures are **calculated** from the runs recorded above (Iris Xe laptop, WebGPU, 30% cap),
for a visit of 3 minutes, with the duplicate rate (5%) and the known-answer rate (2%) of the job specs.

- **First visit:** the model is loaded, and the browser is new to the site. Its first result is a test task with a
  known answer, and the next 19 are each done a second time by another browser, so each counts for half.
- **Return visit:** the browser already has 20 accepted results on the site. The loading time from the browser's
  storage was recorded for one job only. For the others, the first loading time is used, which gives a lower bound.

| Job | Raw speed | Raw, per visit | First load | Useful, first visit | Return load | Useful, return visit |
|---|---|---|---|---|---|---|
| embed-minilm | 17.9 passages/s | 3,222 | 9 s | 2,848 (88%) | 1.3 s | 2,985 (93%) |
| sentiment-distilbert | 7.2 texts/s | 1,296 | 22.5 s | 1,049 (81%) | not measured | ≥ 1,058 (82%) |
| classify-image-mobilevit | 3.4 images/s | 612 | 2.7 s | 553 (90%) | not measured | ≥ 563 (92%) |
| transcribe-whisper-tiny-en | 0.33 clips/s (22 s each) | 60 | 10.8 s | 43 (72%) | not measured | ≥ 52 (88%) |
| transcribe-moonshine-tiny | 0.31 clips/s | 56 | 6.4 s | 42 (74%) | not measured | ≥ 51 (90%) |
| transcribe-whisper-base | 0.15 clips/s | 26 | 19.9 s | 13 (48%) | not measured | ≥ 22 (83%) |
| detect-objects-yolos | 0.08 images/s | 14 | 3.4 s | 7 (46%) | not measured | ≥ 13 (92%) |
| alt-text-vit-gpt2 | 0.22 images/s | 39 | 83.7 s | 10 (26%) | not measured | ≥ 19 (50%) |

Findings:

1. **Loading dominates for large models.** The largest one keeps a quarter of its raw work on a first visit.
2. **Verification dominates for slow tasks.** A new browser that completes fewer than 20 tasks keeps less than half,
   whatever the model.
3. **For a trusted browser, verification costs about 7%.** A test (`apps/platform/test/checks.test.ts`) confirms that
   the calculation agrees with the task queue.

Limits: one laptop and one connection; loading includes the download, which varies with the connection; rejected
results and unfinished tasks at the end of a visit are not counted. The hosted network's measured shares of useful
results, copies and tests are published at [pagewatt.com/stats](https://pagewatt.com/stats/#verification).

## Trial factoring for GIMPS (23 December 2026)

`packages/factor`: trial factoring of Mersenne numbers M(p) = 2^p − 1, by candidates q = 2kp + 1 in 960 of
4620 classes, a sieve of the 64 odd primes from 13 to 331, and 3 × 32-bit Montgomery arithmetic (q < 2^95).
The WebGPU kernel, its plain JavaScript port and a BigInt reference test exactly the same candidates.
Measured on the reference laptop (Intel Iris Xe, gen-12lp, Chrome, headless, no cap):

| Check | Result |
|---|---|
| Published factors of M59, M67, M83, M97, M101 (2), M103, M109, from 2^39 to 2^83 | 8 of 8 found on the GPU, including one 100 million candidates into a piece |
| GPU against CPU port, 12 pieces of up to 20,000 candidates from 2^40 to 2^94 | identical factors, counts and checksums |
| GPU speed, one piece of 2^27 candidates at 2^74 for p = 120,000,007 | 2.68 s: 50 million candidates/s (46% left after the sieve) |
| CPU port speed (JavaScript, one thread) | 200,000 candidates/s |

One task is one piece of at most 2^27 candidates: about 9 s at a 30% cap on this GPU. Each result carries
the number of candidates tested and a checksum (the sum mod 2^32 of the low 32 bits of 2^p·2^96 mod q), so
two honest runs of a task always agree, even when no factor is found.

### Version 1.1 (23 December 2026)

After a review on mersenneforum.org, which compared the speed with mfakto's (about 810 million candidates/s
on an Iris Xe for M270037489 from 2^79 to 2^80, deduced from published result times, with the CPU fully
loaded), the kernel changed in two ways. The sieve now uses every prime from 13 to 65,521 and runs in
workgroup memory: each workgroup marks the multiples in a bitmap of 2,048 candidates, then gathers the
candidates left into a list shared evenly between its threads. Before, each thread computed 128 integer
remainders per candidate. The five leading bits of p are also applied by doubling instead of squaring.
A dedicated Montgomery squaring was tried and dropped: its carry chains were slower on this GPU than the
three products it saves (110 against 156 million candidates/s).

| Check (same laptop, median of 7 runs) | Result |
|---|---|
| Published factors, as above, up to 100 million candidates into a piece | 8 of 8 found on the GPU |
| GPU against CPU port, 12 pieces of 20,000 candidates from 2^40 to 2^94, p up to 4,294,967,291 | identical factors, counts and checksums |
| GPU speed, 2^24 candidates at 2^79 for p = 270,037,489, version 1.0 | 51 million candidates/s (46% left after the sieve) |
| GPU speed, same piece, version 1.1 | 164 million candidates/s (24% left after the sieve) |
| Sieve limit 2^15, 2^16, 2^17 | 157, about 160, 156 to 162 million candidates/s: 2^16 kept |

Version 1.1 is therefore about a fifth of mfakto's speed on the same kind of GPU. At full speed it would take
about 16 days for the range above, against 3.3 days for mfakto. Result lines (`tfResultLine` in
`packages/factor/src/result.ts`) follow the JSON format of the existing GIMPS programs, and their checksum (a
CRC-32 of the fields) reproduces those of three published mfakto lines.
