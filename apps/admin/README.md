# PageWatt admin console (admin.pagewatt.com)

The console of the platform administrator: live figures, network, work and quality, market, money, review queue,
kill switches, alerts, audit log and history. A Worker serves the pages and forwards `/api/x` to the
platform's `/v1/admin/x` over a service binding, adding the admin token itself: the browser never sees it.

Nothing is served unless the request carries a valid **Cloudflare Access** token. The Worker checks the
token's signature, audience and issuer itself, and answers 403 to everything if Access isn't configured.

## Set it up (once, about 10 minutes)

Cloudflare Zero Trust is free for up to 50 users; you need one.

1. **Zero Trust team.** Cloudflare dashboard → **Zero Trust**. If asked, pick a team name (for example
   `pagewatt`) and the **Free** plan (a payment card may be asked for; nothing is charged on Free).
   Your team domain is then `pagewatt.cloudflareaccess.com` (Settings → Custom Pages shows it).
2. **Login method.** Zero Trust → Settings → Authentication → Login methods: keep **One-time PIN**
   (a code sent by email). Nothing else is needed.
3. **Access application.** Zero Trust → Access → Applications → **Add an application** → **Self-hosted**.
   - Application name: `PageWatt admin`. Session duration: 24 hours.
   - Application domain: subdomain `admin`, domain `pagewatt.com`, path empty.
   - Policy: name `Platform admin only`, action **Allow**, include **Emails** → your email address (only that one).
   - Save. Open the application again and copy its **Application Audience (AUD) Tag**.
4. **Deploy the Worker** (from the repo root): `pnpm --filter @pagewatt/admin run deploy`.
   This creates `pagewatt-admin` on `admin.pagewatt.com`. The platform must have migration 0005 applied
   first: `cd apps/platform && npx wrangler d1 migrations apply pagewatt --remote`, then deploy the
   platform (`pnpm --filter @pagewatt/platform run deploy`) so the admin routes and the daily cron exist.
5. **Secrets of the admin Worker** (from `apps/admin`):
   ```
   npx wrangler secret put ACCESS_TEAM_DOMAIN   # pagewatt.cloudflareaccess.com
   npx wrangler secret put ACCESS_AUD           # the AUD tag from step 3
   npx wrangler secret put ADMIN_TOKEN          # the same value as the platform's ADMIN_TOKEN
   npx wrangler secret put ACCESS_EMAILS        # optional: your email again (a second check)
   ```
6. **workers.dev.** Workers & Pages → `pagewatt-admin` → Settings → Domains & Routes: turn **off** the
   `workers.dev` route, so the console is only reachable through Access. (It would refuse requests there
   anyway: they carry no Access token.)
7. Open https://admin.pagewatt.com: Access asks for your email, sends a code, and the console opens.

If you see "403 Forbidden — Cloudflare Access is not set up", step 5 is missing. "Sign in through
Cloudflare Access" means the token was refused: check the AUD tag and team domain.

## What it costs

- Only Overview and Market refresh by themselves, every 15 seconds, and only while the tab is visible.
  Every other page loads once (Refresh button).
- Live numbers come from small D1 reads (today's capacity counters, a few rows). Contributors today are
  counted at most every 5 minutes; site queue health (which reads every task row of a site) at most every
  10 minutes, for the 5 busiest sites only.
- History reads one table of daily rollups, written once a day by the platform's single cron trigger
  (00:20 UTC). `POST /api/rollup {"days": 7}` recomputes past days if needed.
- The global pause and stopped sites cost one tiny D1 read per platform instance every 15 seconds.
- Usage against the amounts included in the paid plan is read from Cloudflare every hour by the budget guard
  (`apps/platform/src/budget.ts`).

## Local development

`npx vite build` builds `dist/`. The Worker logic is tested in `test/access.test.ts` (Access token checks,
forwarding, the admin token added server-side). For a local run you need the platform running with
`wrangler dev` and Access variables; the easiest check is the deployed console behind Access.
