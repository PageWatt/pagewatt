// "Remove all my data" for PageWatt's own sites (pagewatt.com, impact., overnight., dashboard., demo., tales.).
// These origins belong to PageWatt entirely, so everything stored on them is removed: localStorage,
// sessionStorage, Cache API, IndexedDB (models, fleet device keys), service workers and cookies.
// Belt and braces: /wipe-now.txt is served with Clear-Site-Data: "cache", "cookies", "storage", which also
// clears HttpOnly cookies the page script can't reach. Other websites' PageWatt data is stored under
// those websites (browser storage is per site): remove it there (meter → Remove PageWatt data).
// Docs: pagewatt.com/docs/wipe/

/** For each app's _headers file (Cloudflare static assets). */
export const WIPE_HEADERS = `/wipe-now.txt\n  Clear-Site-Data: "cache", "cookies", "storage"\n  Cache-Control: no-store\n`;

/** Removes everything this origin stored in the browser. Resolves to the MB freed, when the browser says. */
export async function wipeOrigin(): Promise<number | null> {
  const usage = async () => { try { return (await navigator.storage.estimate()).usage ?? null; } catch { return null; } };
  const before = await usage();
  try { localStorage.clear(); } catch { /* blocked */ }
  try { sessionStorage.clear(); } catch { /* blocked */ }
  try { for (const n of await caches.keys()) await caches.delete(n); } catch { /* none */ }
  try {
    // databases() is missing in some browsers: PageWatt's own databases (fleet device keys) are named too.
    const dbs = await (indexedDB as IDBFactory & { databases?(): Promise<Array<{ name?: string }>> }).databases?.() ?? [];
    const names = [...new Set(['pagewatt-fleet', ...dbs.map(d => d.name)])];
    await Promise.all(names.map(name => new Promise<void>(done => {
      if (!name) return done();
      const r = indexedDB.deleteDatabase(name);
      r.onsuccess = r.onerror = r.onblocked = () => done();
    })));
  } catch { /* none */ }
  try { for (const r of await navigator.serviceWorker?.getRegistrations() ?? []) await r.unregister(); } catch { /* none */ }
  for (const c of document.cookie.split(';')) {
    const name = c.split('=')[0]!.trim();
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  }
  await fetch('/wipe-now.txt', { cache: 'no-store', credentials: 'include' }).catch(() => null);
  const after = await usage();
  return before !== null && after !== null ? Math.max(0, Math.round((before - after) / 1e6)) : null;
}

/**
 * /wipe on each PageWatt site: a page with one button (nothing is removed on page load, so a
 * prefetch or a stray link can't wipe anything). `extra` explains what this site keeps (e.g. fleet keys).
 */
export function wipePage(site: string, extra = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Remove all my PageWatt data from ${site}</title><meta name="robots" content="noindex">
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:620px;margin:48px auto;padding:0 20px;color:#141413;background:#fff}
@media (prefers-color-scheme:dark){body{color:#f1f1ec;background:#1c1c1b}a{color:#8fb0ff}}
button{font:inherit;font-weight:600;padding:10px 18px;border-radius:6px;border:0;background:#ffcc1f;color:#0c0c0b;cursor:pointer}
#out{margin-top:16px;font-weight:600}</style></head><body>
<h1>Remove all my PageWatt data from ${site}</h1>
<p>This removes everything ${site} stored in this browser: settings, the random contributor key, downloaded AI models,
cookies (you will be logged out), and the installed app's offline files.${extra ? ' ' + extra : ''}</p>
<p>Other websites where you lent compute keep their own copy: open each one and use <b>Remove PageWatt data from this site</b>
in the PageWatt meter. <a href="https://pagewatt.com/docs/wipe/">What PageWatt stores, and how to remove it by hand</a>.</p>
<button id="go">Remove all my data</button><p id="out" role="status"></p>
<script>${wipeOrigin.toString()}
document.getElementById('go').onclick=async()=>{if(!confirm('Remove all PageWatt data from ${site}?'))return;
const mb=await wipeOrigin();document.getElementById('out').textContent='Done: everything is removed'+(mb?', about '+mb+' MB freed.':'.');};</script>
</body></html>`;
}

/** The files each app adds to its build output. */
export const wipeFiles = (site: string, extra = ''): Record<string, string> =>
  ({ '_headers': WIPE_HEADERS, 'wipe.html': wipePage(site, extra), 'wipe-now.txt': 'PageWatt data removed from this browser for this site.\n' });

/** Vite plugin: adds the wipe files to the build. */
export const wipePlugin = (site: string, extra = '') => ({
  name: 'pagewatt-wipe',
  generateBundle(this: { emitFile(f: { type: 'asset'; fileName: string; source: string }): string }) {
    for (const [fileName, source] of Object.entries(wipeFiles(site, extra))) this.emitFile({ type: 'asset', fileName, source });
  }
});
