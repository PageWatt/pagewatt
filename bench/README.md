# Job bench

Measures any PageWatt job spec in a real browser: throughput, useful verified work per visit
(after model loading and verification, for new and returning visitors), value per visit and a quality sample.
Recorded results are in `RESULTS.md`.

```sh
pnpm install
pnpm bench          # opens http://localhost:5173
```

- Jobs are the pinned specs in `packages/spec/examples/` (presets and plain tasks). Add one there and run
  `pnpm pin-model <file>`: it lists every model file with its sha256.
- Each job runs in a Web Worker on the approved, version-pinned runtime from `@pagewatt/spec`,
  loading the exact model revision named in the spec.
- Throughput counts the rests the usage cap enforces, so a 30% run is what a default contributor delivers.
- Any task the runtime supports can be benched: text, image and audio inputs have fixed public samples.
- Quality: text and image tasks show samples for you to rate; speech recognition reports word error rate
  on a public-domain clip.
- Image presets (alt text, OCR, image embeddings): photos are 8 sample images; OCR reads two scanned pages of
  *The Time Machine* (1895, Wikimedia Commons) and reports the character error rate against Wikisource's
  proofread text; image embeddings show each photo's closest neighbour for you to rate.
  To measure them: run `alt-text-florence2`, `alt-text-florence2-detailed`, `ocr-florence2` and `image-embed-clip`,
  each on GPU and CPU at the 30% cap, then "Check quality" on each, rate the rows, and paste
  "Copy results as JSON" into `RESULTS.md` (section "Image presets").
- "Copy results as JSON" exports device info, runs and ratings, to paste into `RESULTS.md`.

`compute-bench.html` is the first, single-file bench (embedding and opus-mt only), kept for reference.
