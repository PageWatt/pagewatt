// Cloudflare Access check. Access puts a signed token (JWT, RS256) in the Cf-Access-Jwt-Assertion
// header of every request it lets through. We verify it ourselves, so a request that reaches the
// Worker some other way (workers.dev, a misconfigured route) is refused.
// https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/

export interface AccessEnv {
  /** The Zero Trust team domain, e.g. "pagewatt.cloudflareaccess.com". */
  ACCESS_TEAM_DOMAIN?: string;
  /** The Access application's audience (AUD) tag. */
  ACCESS_AUD?: string;
  /** Optional extra check: comma-separated emails allowed (the Access policy is the main gate). */
  ACCESS_EMAILS?: string;
}

export interface AccessUser { email: string }

type Fetch = (url: string) => Promise<Response>;

const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
const team = (domain: string) => `https://${domain.replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;

let certs: { issuer: string; keys: Map<string, CryptoKey>; fetched: number } | null = null;

/** Access signing keys, cached; fetched again for an unknown key id (rotation), at most once a minute. */
async function signingKey(issuer: string, kid: string, fetchFn: Fetch, now: number): Promise<CryptoKey | null> {
  if (certs?.issuer === issuer && certs.keys.has(kid)) return certs.keys.get(kid)!;
  if (certs?.issuer === issuer && now - certs.fetched < 60_000) return null;
  const r = await fetchFn(`${issuer}/cdn-cgi/access/certs`);
  if (!r.ok) return null;
  const { keys = [] } = await r.json() as { keys?: Array<JsonWebKey & { kid?: string }> };
  const map = new Map<string, CryptoKey>();
  for (const k of keys) {
    if (!k.kid || k.kty !== 'RSA') continue;
    try { map.set(k.kid, await crypto.subtle.importKey('jwk', k, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])); } catch { /* skip */ }
  }
  certs = { issuer, keys: map, fetched: now };
  return map.get(kid) ?? null;
}

/** The Access user of a request, or null when the token is missing, forged, expired or for another app. */
export async function verifyAccess(req: Request, env: AccessEnv, fetchFn: Fetch = u => fetch(u), now = Date.now()): Promise<AccessUser | null> {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null;
  const token = req.headers.get('cf-access-jwt-assertion');
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64url(parts[0]!))) as { alg?: string; kid?: string };
    const claims = JSON.parse(new TextDecoder().decode(b64url(parts[1]!))) as { aud?: string | string[]; iss?: string; exp?: number; nbf?: number; email?: string };
    if (header.alg !== 'RS256' || !header.kid) return null;
    const issuer = team(env.ACCESS_TEAM_DOMAIN);
    const key = await signingKey(issuer, header.kid, fetchFn, now);
    if (!key) return null;
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(parts[2]!), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!ok) return null;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const t = now / 1000;
    if (!aud.includes(env.ACCESS_AUD) || claims.iss !== issuer) return null;
    if (typeof claims.exp !== 'number' || claims.exp < t || (typeof claims.nbf === 'number' && claims.nbf > t + 60)) return null;
    const email = (claims.email ?? '').toLowerCase();
    if (env.ACCESS_EMAILS) {
      const allowed = env.ACCESS_EMAILS.split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
      if (!allowed.includes(email)) return null;
    }
    return { email };
  } catch { return null; }
}

/** For tests: forget cached keys. */
export function resetAccessKeys() { certs = null; }
