# PageWatt

**Readerpower for your website.** Visitors lend a capped slice of their browser's GPU instead of
seeing ads. That compute runs small AI jobs (embeddings, translation drafts, transcription…) for the
site they are reading. See [SPEC.md](SPEC.md).

## Principles

1. **Opt-in only.** Nothing runs without the visitor's explicit choice. Visible meter. Stops when the tab is hidden.
2. **Every job has a privacy level.** Readers' browsers only get public content (open) or pseudonymized
   fragments; private work runs only on its own organization's enrolled devices, end-to-end encrypted.
3. **Declarative jobs, no arbitrary code.** A job names an approved runtime and a pinned, hashed model.
4. **No token, no crypto.** Contributor credits are non-transferable and non-cash.
5. **Open-source core, hosted service.** Runner, spec, recipes and widgets are open source.
6. **Never hold money directly.** Payments go through Stripe Connect.

## Repo

| Path | What |
|---|---|
| `packages/spec` | Job spec v0.1: JSON Schema, types, validator, model pinning, example jobs |
| `packages/recipes` | Run a job's tasks on an approved runtime (embed, translate, transcribe) |
| `bench` | Job bench: measure any job spec in a browser |

```sh
pnpm install
pnpm test        # vitest
pnpm typecheck
pnpm bench       # job bench at http://localhost:5173
```

License: to be decided (MIT or Apache-2.0) before the repo goes public.
