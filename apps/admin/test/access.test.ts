import { beforeEach, describe, expect, it } from 'vitest';
import { resetAccessKeys, verifyAccess } from '../worker/access.ts';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { handle, THEME_SCRIPT_HASH, type Env } from '../worker/index.ts';

const TEAM = 'pagewatt.cloudflareaccess.com', AUD = 'aud-tag-123';
const b64 = (b: Uint8Array | string) => Buffer.from(b).toString('base64url');

async function keyPair() {
  const k = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  return { ...k, jwk: { ...(await crypto.subtle.exportKey('jwk', k.publicKey)), kid: 'k1' } };
}
const pair = await keyPair(), other = await keyPair();
const certs = async (url: string) => { expect(url).toBe(`https://${TEAM}/cdn-cgi/access/certs`); return Response.json({ keys: [pair.jwk] }); };

async function token(claims: Record<string, unknown>, key: CryptoKey = pair.privateKey, kid = 'k1') {
  const head = b64(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })), body = b64(JSON.stringify(claims));
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64(sig)}`;
}
const now = Date.now(), good = { aud: [AUD], iss: `https://${TEAM}`, exp: now / 1000 + 600, iat: now / 1000, email: 'the operator@example.org' };
const req = (jwt?: string, path = '/', init: RequestInit = {}) =>
  new Request(`https://admin.pagewatt.com${path}`, { ...init, headers: { ...(jwt ? { 'cf-access-jwt-assertion': jwt } : {}), ...(init.headers as Record<string, string> ?? {}) } });

describe('Cloudflare Access check', () => {
  beforeEach(() => resetAccessKeys());
  const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };

  it('accepts a valid token and returns the email', async () => {
    expect(await verifyAccess(req(await token(good)), env, certs, now)).toEqual({ email: 'ada@example.org' });
    expect(await verifyAccess(req(await token(good)), { ...env, ACCESS_TEAM_DOMAIN: `https://${TEAM}/` }, certs, now)).not.toBeNull();
  });
  it('refuses missing, forged, expired, wrong-audience and wrong-issuer tokens', async () => {
    expect(await verifyAccess(req(), env, certs, now)).toBeNull();
    expect(await verifyAccess(req('a.b'), env, certs, now)).toBeNull();
    expect(await verifyAccess(req(await token(good, other.privateKey)), env, certs, now)).toBeNull();
    expect(await verifyAccess(req(await token({ ...good, exp: now / 1000 - 1 })), env, certs, now)).toBeNull();
    expect(await verifyAccess(req(await token({ ...good, aud: ['another-app'] })), env, certs, now)).toBeNull();
    expect(await verifyAccess(req(await token({ ...good, iss: 'https://evil.cloudflareaccess.com' })), env, certs, now)).toBeNull();
    expect(await verifyAccess(req(await token(good, pair.privateKey, 'unknown-kid')), env, certs, now)).toBeNull();
    const t = await token(good), [h, , s] = t.split('.');
    expect(await verifyAccess(req(`${h}.${b64(JSON.stringify({ ...good, email: 'mallory@example.org' }))}.${s}`), env, certs, now)).toBeNull();
  });
  it('applies the optional email list, and refuses everything when Access is not configured', async () => {
    expect(await verifyAccess(req(await token(good)), { ...env, ACCESS_EMAILS: 'someone@else.org' }, certs, now)).toBeNull();
    expect(await verifyAccess(req(await token(good)), { ...env, ACCESS_EMAILS: ' ada@example.org ' }, certs, now)).not.toBeNull();
    expect(await verifyAccess(req(await token(good)), {}, certs, now)).toBeNull();
  });
});

describe('admin Worker', () => {
  beforeEach(() => resetAccessKeys());
  const forwarded: Request[] = [];
  const env = (over: Partial<Env> = {}): Env => ({
    ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ADMIN_TOKEN: 'secret-token',
    ASSETS: { fetch: async () => new Response('<html>console</html>') } as unknown as Fetcher,
    PLATFORM: { fetch: async (r: Request) => { forwarded.push(r); return Response.json({ ok: true }, { headers: { 'access-control-allow-origin': '*' } }); } } as unknown as Fetcher,
    ...over
  });

  it('serves nothing without Access set up or without a valid token', async () => {
    expect((await handle(req(await token(good)), env({ ACCESS_AUD: undefined }), certs)).status).toBe(403);
    expect((await handle(req(), env(), certs)).status).toBe(403);
    expect((await handle(req(undefined, '/api/overview'), env(), certs)).status).toBe(403);
    expect(forwarded).toHaveLength(0);
  });
  it('forwards /api/* to /v1/admin/* with the admin token added server-side', async () => {
    const jwt = await token(good);
    const page = await handle(req(jwt), env(), certs);
    expect(await page.text()).toContain('console');
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    const r = await handle(req(jwt, '/api/market?x=1', { headers: { authorization: 'Bearer forged', cookie: 'CF_Authorization=abc' } }), env(), certs);
    expect(r.status).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
    const f = forwarded.at(-1)!;
    expect(new URL(f.url).pathname + new URL(f.url).search).toBe('/v1/admin/market?x=1');
    expect(f.headers.get('authorization')).toBe('Bearer secret-token');
    expect(f.headers.get('cookie')).toBeNull();
    expect(await (await handle(req(jwt, '/api/me'), env(), certs)).json()).toEqual({ email: 'ada@example.org' });
  });
  it('refuses changes without the console header (cross-site posts)', async () => {
    const jwt = await token(good);
    const n = forwarded.length;
    expect((await handle(req(jwt, '/api/controls/pause', { method: 'POST', body: '{"paused":true}' }), env(), certs)).status).toBe(403);
    expect(forwarded).toHaveLength(n);
    const ok = await handle(req(jwt, '/api/controls/pause', { method: 'POST', body: '{"paused":true}', headers: { 'x-pagewatt': 'admin', 'content-type': 'application/json' } }), env(), certs);
    expect(ok.status).toBe(200);
    expect(await forwarded.at(-1)!.text()).toBe('{"paused":true}');
  });
});

describe('theme script', () => {
  it('the inline theme script in index.html is the one the CSP allows', () => {
    const html = readFileSync(join(import.meta.dirname, '..', 'index.html'), 'utf8');
    const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]!);
    expect(inline).toHaveLength(1);
    expect(`sha256-${createHash('sha256').update(inline[0]!).digest('base64')}`).toBe(THEME_SCRIPT_HASH);
  });
});
