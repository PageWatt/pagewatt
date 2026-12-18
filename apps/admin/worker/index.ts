// admin.pagewatt.com: the platform admin's console (SPEC §9). Serves the console's pages and forwards /api/x to
// the platform's /v1/admin/x over a service binding, adding the admin token here: the browser never
// sees it. Nothing is served without a valid Cloudflare Access token.

import { verifyAccess, type AccessEnv } from './access.ts';

export interface Env extends AccessEnv { PLATFORM: Fetcher; ASSETS: Fetcher; ADMIN_TOKEN?: string }

/** SHA-256 of the inline theme script in index.html (applies the saved theme before first paint). */
export const THEME_SCRIPT_HASH = 'sha256-tjAwCXwu/AK0d5zi6dT2OTvkfJFKfZHJJWrEzXKgrHg=';

const SECURITY = {
  'content-security-policy': `default-src 'self'; script-src 'self' '${THEME_SCRIPT_HASH}'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store'
};

const deny = (why: string) => new Response(`403 Forbidden\n\n${why}\n`, { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8', ...SECURITY } });
const withSecurity = (res: Response) => { const out = new Response(res.body, res); for (const [k, v] of Object.entries(SECURITY)) out.headers.set(k, v); return out; };

export async function handle(req: Request, env: Env, fetchFn?: (url: string) => Promise<Response>): Promise<Response> {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return deny('Cloudflare Access is not set up for this console (ACCESS_TEAM_DOMAIN and ACCESS_AUD).');
  const user = await verifyAccess(req, env, fetchFn);
  if (!user) return deny('Sign in through Cloudflare Access.');

  const url = new URL(req.url);
  if (!url.pathname.startsWith('/api/')) return withSecurity(await env.ASSETS.fetch(req));

  if (url.pathname === '/api/me') return withSecurity(Response.json({ email: user.email }));
  if (!env.ADMIN_TOKEN) return withSecurity(Response.json({ error: 'ADMIN_TOKEN is not set on the admin Worker.' }, { status: 503 }));
  // Changes need a header another site can't add to a request (no CORS here): stops cross-site posts
  // that would ride on the Access cookie.
  if (req.method !== 'GET' && req.headers.get('x-pagewatt') !== 'admin') return withSecurity(Response.json({ error: 'missing x-pagewatt header' }, { status: 403 }));

  const target = new URL(url.pathname.replace(/^\/api\//, '/v1/admin/') + url.search, 'https://platform.internal');
  const headers = new Headers({ authorization: `Bearer ${env.ADMIN_TOKEN}` });
  const type = req.headers.get('content-type');
  if (type) headers.set('content-type', type);
  const res = await env.PLATFORM.fetch(new Request(target, { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text() }));
  const out = withSecurity(res);
  out.headers.delete('access-control-allow-origin');
  return out;
}

export default { fetch: (req: Request, env: Env) => handle(req, env) } satisfies ExportedHandler<Env>;
