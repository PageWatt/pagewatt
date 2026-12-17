# @pagewatt/platform

The PageWatt API on Cloudflare: one Worker for HTTP, one Durable Object per site that holds that
site's queue (jobs, tasks, leases, results, contributor strikes) in its own SQLite database.

- `src/queue.ts`: all the logic (leasing fractional work, verification, bans). No HTTP, no Cloudflare:
  tested in Node with `node:sqlite` (`test/queue.test.ts`).
- `src/site.ts`: the Durable Object, a thin wrapper around `Queue`.
- `src/index.ts`: routes and input checks (SPEC.md §4.4).

## Run locally

```sh
echo "ADMIN_TOKEN=<any long random string>" > apps/platform/.dev.vars   # git-ignored
pnpm --filter @pagewatt/platform dev                                    # http://localhost:8787
```

Create a job (needs the token): `POST /v1/sites/<site>/jobs` with
`{ "spec": <job spec>, "inputs": [{ "ref": "...", "input": "..." }], "knownAnswers": [...] }`.
Browsers call `POST /v1/lease` and `POST /v1/submit`. Progress and results are public:
`GET /v1/sites/<site>/jobs/<id>` and `.../results`.

Not deployed yet: it goes live with the runner and demo site (rest of M2).
