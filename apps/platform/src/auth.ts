// Site-owner login: email links (Resend), GitHub and Google. Each method is on when its secrets are set.
// Identity is a verified email address; nothing else about the owner is kept.
//
//   GET  /v1/auth/providers              which methods are on
//   POST /v1/auth/email      {email}      sends a login link to <dashboard>/login#token=…
//   POST /v1/auth/email/verify {token}    the dashboard posts the link's token: sets the session
//   GET  /v1/auth/github/start | /callback
//   GET  /v1/auth/google/start | /callback
//   GET|POST /v1/auth/2fa               second step for accounts with 2FA (security.ts)
//   POST /v1/auth/logout
//
// These routes are reached through the dashboard (/api/auth/… → /v1/auth/…), so the session cookie
// belongs to the dashboard's origin only.

import { randomToken } from './db.ts';
import { cookie, fail, json, redirect, SESSION_COOKIE, sessionCookie, body, type Env } from './http.ts';
import { requestMeta } from './iam.ts';
import { normalizeEmail, Owners, PENDING_MINUTES, SESSION_DAYS } from './owners.ts';
import { needsSecondFactor, secondFactorRoutes } from './security.ts';
import { restoreAccount } from './deletion.ts';

const STATE_COOKIE = '__Host-pw_oauth';

export function providers(env: Env) {
  return {
    email: !!env.RESEND_API_KEY || env.DEV_MODE === '1',
    github: !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
    google: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
  };
}

export const dashboard = (env: Env) => (env.DASHBOARD_ORIGIN ?? 'https://dashboard.pagewatt.com').replace(/\/$/, '');

/** Sends an email through Resend. False when it failed (or no email service is set up). */
export async function sendEmail(env: Env, to: string, subject: string, text: string, html: string): Promise<boolean> {
  if (!env.RESEND_API_KEY) return false;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM ?? 'PageWatt <login@pagewatt.com>', to: [to], subject, text, html })
  });
  return r.ok;
}

/**
 * After the first factor (email link, GitHub, Google): a full session, or a pending one when the person
 * has 2FA and this device isn't trusted (security.ts). Logging in restores an account scheduled for deletion.
 */
async function firstFactor(req: Request, env: Env, owners: Owners, email: string): Promise<{ cookie: string; pending: boolean; restored: boolean }> {
  const owner = await owners.ownerFor(email);
  const pending = await needsSecondFactor(env, req, owner.id);
  const restored = pending ? false : await restoreAccount(env, req, owner); // with 2FA: after the code (security.ts)
  const token = await owners.createSession(owner.id, requestMeta(req), pending);
  return { cookie: sessionCookie(token, pending ? PENDING_MINUTES * 60 : SESSION_DAYS * 86400), pending, restored };
}

async function signIn(req: Request, env: Env, owners: Owners, email: string, home: string): Promise<Response> {
  const f = await firstFactor(req, env, owners, email);
  return redirect(f.pending ? `${home}/login#2fa` : `${home}/${f.restored ? '#restored' : ''}`, { 'set-cookie': f.cookie });
}

export async function handleAuth(req: Request, env: Env, owners: Owners, path: string[]): Promise<Response> {
  const [, , method, step] = path; // v1 auth <method> <step>
  const home = dashboard(env);

  if (method === 'providers' && req.method === 'GET') return json(providers(env));

  if (method === 'logout' && req.method === 'POST') {
    const t = cookie(req, SESSION_COOKIE);
    if (t) await owners.endSession(t);
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
  }

  if (method === '2fa') return secondFactorRoutes(req, env, owners);

  if (method === 'email' && req.method === 'POST' && !step) {
    if (!providers(env).email) return fail(503, 'Email login is not set up on this platform.');
    const email = normalizeEmail((await body<{ email?: string }>(req))?.email);
    if (!email) return fail(400, 'Give a valid email address.');
    const link = await owners.createLoginLink(email);
    if ('error' in link) return fail(429, link.error);
    const url = `${home}/login#token=${link.token}`;
    if (!env.RESEND_API_KEY) return json({ sent: false, devLink: url }); // local development only
    const sent = await sendEmail(env, email, 'Your PageWatt login link',
      `Open this link to log in to PageWatt (valid ${15} minutes, once):\n\n${url}\n\nIf you didn't ask for it, ignore this email.`,
      `<p>Open this link to log in to PageWatt (valid 15 minutes, once):</p><p><a href="${url}">Log in to PageWatt</a></p><p>If you didn't ask for it, ignore this email.</p>`);
    if (!sent) return fail(502, 'The login email could not be sent. Try again in a minute.');
    return json({ sent: true });
  }

  if (method === 'email' && step === 'verify' && req.method === 'POST') {
    const token = (await body<{ token?: string }>(req))?.token;
    const email = typeof token === 'string' ? await owners.useLoginLink(token) : null;
    if (!email) return fail(400, 'This login link has expired or was already used. Ask for a new one.');
    const f = await firstFactor(req, env, owners, email);
    return json({ ok: true, email, twoFactor: f.pending, restored: f.restored }, 200, { 'set-cookie': f.cookie });
  }

  if ((method === 'github' || method === 'google') && req.method === 'GET') {
    if (!providers(env)[method]) return fail(503, `${method} login is not set up on this platform.`);
    const callback = `${home}/api/auth/${method}/callback`;

    if (step === 'start') {
      const state = randomToken(24);
      const setState = `${STATE_COOKIE}=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`;
      const url = method === 'github'
        ? `https://github.com/login/oauth/authorize?${new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID!, redirect_uri: callback, scope: 'user:email', state, allow_signup: 'true' })}`
        : `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID!, redirect_uri: callback, response_type: 'code', scope: 'openid email', state, prompt: 'select_account' })}`;
      return redirect(url, { 'set-cookie': setState });
    }

    if (step === 'callback') {
      const u = new URL(req.url);
      const code = u.searchParams.get('code'), state = u.searchParams.get('state');
      const clear = `${STATE_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
      const failTo = (why: string) => redirect(`${home}/login#error=${encodeURIComponent(why)}`, { 'set-cookie': clear });
      if (!code || !state || state !== cookie(req, STATE_COOKIE)) return failTo('The login was interrupted. Please try again.');
      try {
        const email = method === 'github' ? await githubEmail(env, code, callback) : await googleEmail(env, code, callback);
        if (!email) return failTo(`Your ${method === 'github' ? 'GitHub' : 'Google'} account has no verified email address.`);
        const r = await signIn(req, env, owners, email, home);
        r.headers.append('set-cookie', clear);
        return r;
      } catch {
        return failTo('The login provider did not answer. Please try again.');
      }
    }
  }
  return fail(404, 'not found');
}

async function githubEmail(env: Env, code: string, redirectUri: string): Promise<string | null> {
  const t = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code, redirect_uri: redirectUri })
  }).then(r => r.json()) as { access_token?: string };
  if (!t.access_token) throw new Error('no token');
  const emails = await fetch('https://api.github.com/user/emails', {
    headers: { authorization: `Bearer ${t.access_token}`, accept: 'application/vnd.github+json', 'user-agent': 'PageWatt' }
  }).then(r => r.json()) as Array<{ email: string; primary: boolean; verified: boolean }>;
  const e = Array.isArray(emails) ? emails.find(x => x.primary && x.verified) : undefined;
  return e ? normalizeEmail(e.email) : null;
}

async function googleEmail(env: Env, code: string, redirectUri: string): Promise<string | null> {
  const t = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!, code, redirect_uri: redirectUri, grant_type: 'authorization_code' })
  }).then(r => r.json()) as { access_token?: string };
  if (!t.access_token) throw new Error('no token');
  const info = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${t.access_token}` } })
    .then(r => r.json()) as { email?: string; email_verified?: boolean };
  return info.email && info.email_verified ? normalizeEmail(info.email) : null;
}
