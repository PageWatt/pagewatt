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
