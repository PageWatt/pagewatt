// "Remove PageWatt data from this site": deletes everything PageWatt stored in this browser for
// this website (browser storage is per site, so other sites keep theirs until wiped there).
// Touches only PageWatt's own items, never the host site's: localStorage/sessionStorage keys that
// start with "pagewatt:" or "pagewatt-", the pagewatt_lend cookie, Cache API caches and IndexedDB
// databases whose names start with "pagewatt". The runner registers no service worker.
// Docs: pagewatt.com/docs/wipe/

import { COOKIE } from './lend.ts';

interface KeyStore { readonly length: number; key(i: number): string | null; removeItem(k: string): void }
export interface WipeEnv {
  local?: KeyStore | null;
  session?: KeyStore | null;
  doc?: { cookie: string } | null;
  secure?: boolean;
  caches?: { keys(): Promise<string[]>; delete(name: string): Promise<boolean> } | null;
  idb?: { databases?(): Promise<Array<{ name?: string }>>; deleteDatabase(name: string): unknown } | null;
  estimate?: (() => Promise<{ usage?: number }>) | null;
  /** IndexedDB databases to delete even if the browser can't list them (Firefox before 126). */
  knownDatabases?: string[];
}
export interface WipeResult { removed: string[]; freedBytes: number | null }

export const isOurs = (name: string) => /^pagewatt[:_-]/.test(name);

const safe = <T>(f: () => T): T | null => { try { return f(); } catch { return null; } };

function browserEnv(): WipeEnv {
  const g = globalThis as any;
  return {
    local: safe(() => g.localStorage), session: safe(() => g.sessionStorage), doc: g.document ?? null,
    secure: g.location?.protocol === 'https:', caches: g.caches ?? null, idb: g.indexedDB ?? null,
    estimate: g.navigator?.storage?.estimate ? () => g.navigator.storage.estimate() : null
  };
}

export async function wipe(env: WipeEnv = browserEnv()): Promise<WipeResult> {
  const removed: string[] = [];
  const usage = async () => (await env.estimate?.().catch(() => null))?.usage;
  const before = await usage();
  for (const [label, s] of [['localStorage', env.local], ['sessionStorage', env.session]] as const) {
    if (!s) continue;
    const keys: string[] = [];
    for (let i = 0; i < s.length; i++) { const k = s.key(i); if (k && isOurs(k)) keys.push(k); }
    for (const k of keys) { s.removeItem(k); removed.push(`${label}: ${k}`); }
  }
  if (env.doc && new RegExp(`(?:^|;\\s*)${COOKIE}=`).test(env.doc.cookie)) {
    env.doc.cookie = `${COOKIE}=; Max-Age=0; Path=/; SameSite=Lax${env.secure ? '; Secure' : ''}`;
    removed.push(`cookie: ${COOKIE}`);
  }
  (globalThis as any).document?.documentElement?.classList?.remove('pagewatt-lending');
  for (const name of (await env.caches?.keys().catch(() => []) ?? []).filter(isOurs)) {
    await env.caches!.delete(name); removed.push(`cache: ${name}`);
  }
  const listed = (await env.idb?.databases?.().catch(() => []) ?? []).map(d => d.name ?? '');
  for (const name of new Set([...listed, ...(env.knownDatabases ?? [])].filter(isOurs))) {
    await new Promise<void>(done => {
      const req = env.idb?.deleteDatabase(name) as any;
      if (!req || typeof req !== 'object' || !('onsuccess' in req)) return done();
      req.onsuccess = req.onerror = req.onblocked = () => done();
    });
    removed.push(`IndexedDB: ${name}`);
  }
  const after = await usage();
  return { removed, freedBytes: before !== undefined && after !== undefined ? Math.max(0, before - after) : null };
}

export const freedText = (r: WipeResult) =>
  r.freedBytes === null ? `${r.removed.length} items removed.` : `${r.removed.length} items removed, about ${Math.round(r.freedBytes / 1e6)} MB freed.`;
