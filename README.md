# PageWatt

**Readerpower for your website.** Visitors lend a capped slice of their browser's GPU instead of seeing
ads. That compute runs small AI jobs (search indexes, transcripts, alt text, tags…) for the site they are
reading. Spare capacity can help other sites or be sold to buyers.

Website: [pagewatt.com](https://pagewatt.com) · Docs: [pagewatt.com/docs](https://pagewatt.com/docs/) ·
Live market: [pagewatt.com/market](https://pagewatt.com/market/) · Job spec: [pagewatt.com/docs/job-spec](https://pagewatt.com/docs/job-spec/)

## Principles

1. **Opt-in only.** Nothing runs without the visitor's explicit choice. A visible meter, Pause and Stop.
   Work stops when the tab is hidden. Phones on battery are off by default.
2. **A contributor only sees what they may see.** Every job has a privacy level: *open* (public content,
   any browser), *private fleet* (the organization's own devices only), *fragmented* (strangers see
   pseudonymized fragments; partial privacy, never called encryption) or *encrypted* (homomorphic, for
   the tiny models it can run).
3. **Declarative jobs, no arbitrary code.** A job names an approved runtime and hash-pinned model files.
   It runs in a sandboxed Web Worker whose only network is the job queue. Programs (WASM…) run only after
   review into the runtime registry.
4. **No token, no crypto.** Contributor credits are non-transferable and never cash.
5. **Open-source core, hosted service.** Everything here is open source. The hosted platform recoups its
   costs through a small fee on paid capacity only; using your own visitors is free.
6. **Never hold money.** Payments and payouts go through Stripe Connect.

## Repository

| Path | What |
|---|---|
| `packages/spec` | Job spec: JSON Schema, types, validator, model pinning, credits, privacy rules |
| `packages/runner` | Browser library: consent banner, meter, WebGPU detection, cap, sandboxed worker, task loop |
| `packages/recipes` | Runs a job's tasks on an approved runtime (any task it supports; presets: embed, transcribe…) |
| `packages/widgets` | Drop-in UI for results, starting with `<pagewatt-search>` |
| `packages/fleet`, `packages/fragment`, `packages/fhe` | Private-fleet keys, pseudonymizer, homomorphic scoring |
| `packages/design` | Design tokens and theme switch shared by every web app |
| `sdk/python`, `sdk/js` | Buyer libraries, `pagewatt` on PyPI and npm: keys, signed orders, sources, quotes, results, OpenAI batch files |
| `apps/platform` | Cloudflare Workers API, Durable Objects (site queues, market), D1, Stripe Connect (test mode) |
| `apps/dashboard` | Site owners', organizations' and buyers' dashboard |
| `apps/site` | pagewatt.com: home, docs, market, download |
| `apps/desktop` | Desktop worker for Windows (one small exe) and Linux (one script) |
| `apps/overnight` | Overnight mode: lend a charging device to your organization's private fleet |
| `apps/admin`, `apps/impact`, `apps/demo`, `apps/cdn`, `apps/testsite` | Admin console, contributor impact, demo, CDN, test site |
| `integrations/mediawiki` | MediaWiki extension |
| `bench` | Job bench: measure any job in a browser, and the measured results the economics rest on |

## Develop

```sh
pnpm install
pnpm test        # vitest
pnpm typecheck
pnpm bench       # job bench at http://localhost:5173
```

The platform runs locally with `wrangler dev` (see `apps/platform/README.md`). To run your own
coordinator instead of the hosted one, see [Self-hosting](https://pagewatt.com/docs/self-hosting/).
The desktop worker builds on Windows with `node apps/desktop/build.mjs` (no SDK needed).

## Security

Please report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE).
