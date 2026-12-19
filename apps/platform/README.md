# @pagewatt/platform

The PageWatt API on Cloudflare: one Worker for HTTP, one Durable Object per site that holds that
site's queue (jobs, tasks, leases, results, contributor strikes, webhook) in its own SQLite database,
and a D1 database for site owners (accounts, sessions, sites, API keys).

- `src/queue.ts`: all the logic (leasing fractional work, verification, bans). No HTTP, no Cloudflare:
  tested in Node with `node:sqlite` (`test/queue.test.ts`).
- `src/site.ts`: the Durable Object, a thin wrapper around `Queue`.
- `src/index.ts`: routes and input checks (SPEC.md §4.4); `src/auth.ts`: login (email link, GitHub, Google);
  `src/owners.ts`: accounts, sites, API keys; `src/domain.ts`: domain verification; `src/extract.ts`:
  reading sitemaps and page text; `src/webhook.ts`: signed webhooks.

## Run locally

```sh
echo "ADMIN_TOKEN=<any long random string>" > apps/platform/.dev.vars   # git-ignored
pnpm --filter @pagewatt/platform dev                                    # http://localhost:8787
```

Create a job (needs the token): `POST /v1/sites/<site>/jobs` with
`{ "spec": <job spec>, "inputs": [{ "ref": "...", "input": "..." }], "knownAnswers": [...] }`.
Browsers call `POST /v1/lease` and `POST /v1/submit`. Progress and results are public:
`GET /v1/sites/<site>/jobs/<id>` and `.../results`.

Live at https://api.pagewatt.com. Owners use it through https://dashboard.pagewatt.com (`apps/dashboard`).

## Stress test

`scripts/stress.ts` sends simulated contributors, honest and cheating, malformed requests, a flood from one address and an
emergency stop to a platform on this computer. It refuses any other address. Start the platform with a throwaway state folder:

```
npx wrangler d1 migrations apply pagewatt --local --persist-to ../../.stress
npx wrangler dev --port 8799 --persist-to ../../.stress
node scripts/stress.ts http://localhost:8799 [malformed,load,random,patient,collusion,takeover,flood,emergency]
```

## Self-host (one site, no accounts)

Run your own collector on your Cloudflare account: remove the `routes` and `d1_databases` entries from
`wrangler.jsonc`, then `npx wrangler deploy` and `npx wrangler secret put ADMIN_TOKEN`. Without a
database, accounts are off and the admin token manages jobs. Point the runner at it with
`data-api="https://<your worker>.workers.dev"`.

## Login methods (each on when its secrets are set)

| Method | Secrets | Callback URL to register |
|---|---|---|
| Email link | `RESEND_API_KEY` (pagewatt.com verified in Resend) | — |
| GitHub | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | `https://dashboard.pagewatt.com/api/auth/github/callback` |
| Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `https://dashboard.pagewatt.com/api/auth/google/callback` |

## Two-factor authentication, deletion, protected accounts (migration 0011)

Apply the migration first: `npx wrangler d1 migrations apply pagewatt --remote`.

- `TOTP_KEY`: encrypts authenticator-app secrets at rest (AES-GCM). Any long random string, set once and never
  changed (changing it makes every enrolled secret unreadable: people would need a 2FA reset):
  `openssl rand -base64 32 | npx wrangler secret put TOTP_KEY` (or run `npx wrangler secret put TOTP_KEY` and paste
  one). Without it, 2FA setup answers "not set up on this platform" (local development uses a fixed dev key).
- `PROTECTED_ACCOUNTS`: comma-separated account ids that can't be deleted, can't have the organizations they own
  deleted, and can't have their 2FA reset, owner role removed or membership removed by someone else (the platform
  owner's account). `npx wrangler secret put PROTECTED_ACCOUNTS`. Your account id is in the dashboard
  (Organization → your personal organization's ID is your account id) or in `/v1/me` (`id`). Never commit it.
- `PLATFORM_ADMINS` (a var in `wrangler.jsonc`, not a secret): comma-separated account ids whose dashboard shows an
  "Admin console" link (`platformAdmin` in `/v1/me`). Falls back to `PROTECTED_ACCOUNTS` when unset. A shortcut only:
  admin.pagewatt.com stays behind Cloudflare Access and the admin token.
- Purge: the hourly cron erases organizations and accounts 30 days after their deletion (2 and 5 per run).
- `SETTLEMENT` (a var in `wrangler.jsonc`): `direct` means that buyers pay sites themselves and the platform only
  keeps the amounts owed (`src/direct.ts`, `src/direct-routes.ts`). Without it, the Stripe Connect code is used
  (`src/pay.ts`, `src/money.ts`), which accepts test keys only. Work sold before the first full hour in direct mode is owed to nobody.
- `connect_closures` lists Stripe Connect accounts of purged organizations: close them in the Stripe dashboard and
  set `closed` (`UPDATE connect_closures SET closed = 1 WHERE stripe_account = '…'`).
- Sole owner locked out (lost phone and recovery codes): check identity out of band, then
  `UPDATE owners SET totp_enabled = NULL, totp_secret = NULL, totp_reset = 1 WHERE email = '…'` and
  `DELETE FROM recovery_codes WHERE owner = '…'`; they enroll again at their next login.
