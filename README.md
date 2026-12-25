# PageWatt

[![CI](https://github.com/PageWatt/pagewatt/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/PageWatt/pagewatt/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/pagewatt?label=npm)](https://www.npmjs.com/package/pagewatt)
[![npm downloads per month](https://img.shields.io/npm/dm/pagewatt?label=npm%20downloads)](https://www.npmjs.com/package/pagewatt)
[![PyPI version](https://img.shields.io/pypi/v/pagewatt?label=PyPI)](https://pypi.org/project/pagewatt/)
[![PyPI downloads per month](https://img.shields.io/pypi/dm/pagewatt?label=PyPI%20downloads)](https://pypi.org/project/pagewatt/)
[![Desktop worker downloads](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fapi.pagewatt.com%2Fv1%2Fproject&query=%24.github.workerDownloads&label=desktop%20worker%20downloads&color=blue)](https://github.com/PageWatt/pagewatt/releases)
[![License](https://img.shields.io/github/license/PageWatt/pagewatt?label=license)](LICENSE)

PageWatt is an open protocol and software for running small AI jobs in web browsers with the consent of
their users. On public websites, visitors can lend part of their device's GPU instead of seeing
advertisements. The work consists of jobs such as search indexes, transcripts, image descriptions and tags
for the site being read. Spare capacity can be used for other sites or sold to buyers. Organizations can
also run the system on their own devices.

Website: [pagewatt.com](https://pagewatt.com) · Documentation: [pagewatt.com/docs](https://pagewatt.com/docs/) ·
Market: [pagewatt.com/market](https://pagewatt.com/market/) · Job spec: [pagewatt.com/docs/job-spec](https://pagewatt.com/docs/job-spec/)

Questions and suggestions are discussed on the [forum](https://github.com/PageWatt/pagewatt/discussions).

## Principles

1. **Consent.** No work runs before the visitor has agreed. A meter with pause and stop buttons remains
   visible, and work stops when the tab is hidden. Each kind of device has its own limit: 30% of the GPU on a
   computer that is plugged in, 15% on battery, 10% on a phone or tablet, and a low battery pauses the work.
2. **Privacy levels.** Each job has a level that determines which browsers may receive its data: *open*
   (public content, any browser), *private fleet* (only the organization's own devices), *fragmented*
   (pseudonymized fragments, which give partial privacy and are not encryption) or *encrypted*
   (homomorphic encryption, for very small models).
3. **Declarative jobs.** A job names an approved runtime and model files identified by their hashes, and
   cannot contain code. It runs in a sandboxed Web Worker. Programs such as WebAssembly modules must be
   reviewed before they are added to the list of runtimes.
4. **No token.** Contributor credits cannot be transferred or exchanged for money.
5. **Open source.** The code in this repository is open source. The hosted platform is funded by a
   disclosed share of 1% of contributed tasks. Work done by a site's own visitors is free.
6. **Payments.** Buyers pay sites directly. PageWatt calculates the amounts from signed receipts, takes no fee, and does not receive or hold funds.

## Repository

| Path | Contents |
|---|---|
| `packages/spec` | Job spec: JSON Schema, types, validator, model pinning, credits, privacy rules |
| `packages/runner` | Browser library: consent banner, meter, WebGPU detection, cap, sandboxed worker, task loop |
| `packages/recipes` | Runs a job's tasks on an approved runtime (any task it supports; presets: embed, transcribe…) |
| `packages/widgets` | UI elements for results, including `<pagewatt-search>` |
| `packages/fleet`, `packages/fragment`, `packages/fhe` | Private-fleet keys, pseudonymizer, homomorphic scoring |
| `packages/design` | Design tokens and theme switch shared by every web app |
| `sdk/python`, `sdk/js` | Buyer libraries, `pagewatt` on PyPI and npm: keys, signed orders, sources, quotes, results, OpenAI batch files |
| `apps/platform` | Cloudflare Workers API, Durable Objects (site queues, market), D1 |
| `apps/dashboard` | Site owners', organizations' and buyers' dashboard |
| `apps/site` | pagewatt.com: home, docs, market, download |
| `apps/desktop` | Desktop worker for Windows (one small exe) and Linux (one script) |
| `apps/overnight` | Overnight mode, which lends a charging device to an organization's private fleet |
| `apps/admin`, `apps/impact`, `apps/demo`, `apps/demos`, `apps/cdn`, `apps/testsite` | Admin console, contributor impact, demo, two demo sites of the market, CDN, test site |
| `integrations/mediawiki`, `integrations/wordpress` | MediaWiki extension, WordPress plugin |
| `bench` | Benchmark for measuring jobs in a browser, with recorded results |

## Development

```sh
pnpm install
pnpm test        # vitest
pnpm typecheck
pnpm bench       # job bench at http://localhost:5173
```

The platform runs locally with `wrangler dev` (see `apps/platform/README.md`). To run your own
coordinator instead of the hosted one, see [Self-hosting](https://pagewatt.com/docs/self-hosting/).
The desktop worker builds on Windows with `node apps/desktop/build.mjs` (no SDK needed).
The browser extension (`apps/extension`, one choice and one model cache for every site) builds with
`pnpm --filter @pagewatt/extension run build`. It is published in the
[Edge Add-ons store](https://microsoftedge.microsoft.com/addons/detail/pagewatt/haneomdpcjmeennofjdfndkllpnhncpf).
It does not work in the background: tasks run only in open, visible pages of sites that use PageWatt.

## Code signing policy

Current releases of the Windows desktop worker are not signed. Roles and release procedure are described in the
[code signing policy](https://pagewatt.com/code-signing/), and data handling in the
[privacy policy](https://pagewatt.com/privacy/#desktop).

## Contributing

Problem reports, proposals and pull requests are described in [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Please report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE).
