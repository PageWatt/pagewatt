# Job bench

Measures any PageWatt job spec in a real browser: throughput, value per visit and a quality sample.
Results feed the economics in `SPEC.md` and the M1 gate (pick the second recipe).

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
- "Copy results as JSON" exports device info, runs and ratings, to paste into `RESULTS.md`.

`compute-bench.html` is the first, single-file bench (embedding and opus-mt only), kept for reference.
