// Shared by wordpress.ts and wiki.ts: starts a PHP site in WordPress Playground (PHP in WebAssembly, nothing is installed)
// and saves a static copy of its pages, styles, scripts, fonts and images. Paths are saved the way the demos Worker
// serves them: /a/b/ as a/b.html, / as index.html, files with an extension under their own name, query strings dropped,
// and a colon (MediaWiki's Special:…, which Windows does not allow in file names) as a tilde.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function playground(args: string[], cwd: string): { server: ChildProcess; ready: Promise<void>; stop: () => void } {
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const server = spawn(`${npx} --yes @wp-playground/cli@3.1.71 server ${args.join(' ')}`, { shell: true, cwd, detached: process.platform !== 'win32' });
  let log = '';
  server.stdout!.on('data', d => { log += d; }); server.stderr!.on('data', d => { log += d; });
  const ready = (async () => {
    const t = Date.now();
    while (!/Ready|is running on/i.test(log)) {
      if (server.exitCode !== null || Date.now() - t > 300_000) throw new Error(`Playground did not start:\n${log.slice(-3000)}`);
      await new Promise(r => setTimeout(r, 300));
    }
  })();
  const stop = () => {
    try { if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' }); else process.kill(-server.pid!); } catch { /* already stopped */ }
  };
  return { server, ready, stop };
}

/** The file a URL path is saved to, under the site's folder. */
export function fileFor(path: string): string {
  const p = decodeURIComponent(path).replace(/:/g, '~');
  if (p === '/' || p === '') return 'index.html';
  return /\.[a-z0-9]+$/i.test(p) ? p.slice(1) : `${p.replace(/^\/|\/$/g, '')}.html`;
}

export interface MirrorOptions {
  base: string;               // http://127.0.0.1:port
  origin: string;             // https://x.pagewatt.com: replaces base in every saved text file
  start: string[];            // paths to begin with
  out: string;                // folder to write
  skip: (path: string, query: string) => boolean;  // paths never fetched (administration, feeds, search…)
  page?: (path: string, html: string) => string;    // changes to an HTML page before it is saved
  limit?: number;
}

/** Fetches every same-site link and asset reachable from `start` and writes them to `out`. */
/** fetch with three attempts: Playground's workers sometimes drop a connection under load. */
async function get(url: string, init: RequestInit): Promise<Response> {
  for (let k = 0; ; k++) {
    try { return await fetch(url, init); } catch (e) { if (k >= 3) throw e; await new Promise(r => setTimeout(r, 1500 * (k + 1))); }
  }
}

export async function mirror(o: MirrorOptions): Promise<{ pages: number; files: number; paths: string[] }> {
  rmSync(o.out, { recursive: true, force: true });
  const seen = new Set<string>(), queue = [...o.start], host = new URL(o.base).host;
  let pages = 0, files = 0, cookie = '';
  const paths: string[] = [];
  const add = (ref: string, from: string) => {
    let u: URL;
    try { u = new URL(ref.replace(/&amp;/g, '&').replace(/\\\//g, '/'), o.base + from); } catch { return; }
    if (u.host !== host || !/^https?:$/.test(u.protocol)) return;
    if (o.skip(u.pathname, u.search)) return;
    // Pages are kept without their query string; WordPress adds ?ver= to assets, which a static server ignores.
    if (!seen.has(u.pathname)) queue.push(u.pathname);
  };
  while (queue.length && seen.size < (o.limit ?? 4000)) {
    const path = queue.shift()!;
    if (seen.has(path)) continue;
    seen.add(path);
    // Playground sets a cookie on the first request and redirects to the same page: the cookie is kept and the page fetched again.
    let r = await get(o.base + path, { redirect: 'manual', headers: { cookie } });
    const set = r.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    if (set) { cookie = cookie ? `${cookie}; ${set}` : set; r = await get(o.base + path, { redirect: 'manual', headers: { cookie } }); }
    // Playground answers its very first request with a redirect to the same page: ask once more.
    if (r.status >= 300 && r.status < 400 && new URL(r.headers.get('location') ?? '', o.base + path).pathname === path) r = await get(o.base + path, { redirect: 'manual', headers: { cookie } });
    if (r.status >= 300 && r.status < 400) { const to = r.headers.get('location'); if (to) add(to, path); continue; }
    if (r.status !== 200) { console.log(`  ${r.status} ${path}`); continue; }
    const type = r.headers.get('content-type') ?? '', file = join(o.out, fileFor(path));
    mkdirSync(dirname(file), { recursive: true });
    if (/text\/html|text\/css|javascript|xml|json|svg/.test(type)) {
      let text = await r.text();
      if (/text\/html/.test(type)) {
        for (const m of text.matchAll(/(href|src|srcset|data-src)=["']([^"']+)["']/g)) {
          // Only srcset lists several URLs, separated by commas.
          for (const part of m[1] === 'srcset' ? m[2]!.split(',') : [m[2]!]) add(part.trim().split(/\s+/)[0]!, path);
        }
        for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) if (!m[1]!.startsWith('data:')) add(m[1]!, path);
        if (o.page) text = o.page(path, text);
        pages++; paths.push(path);
      } else if (/css/.test(type)) {
        for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) if (!m[1]!.startsWith('data:')) add(m[1]!, path);
      } else if (/xml/.test(type)) {
        for (const m of text.matchAll(/<loc>([^<]+)<\/loc>|href="([^"]+)"/g)) add((m[1] ?? m[2])!, path);
      }
      const b = o.base.replace(/\//g, '\\/');
      text = text.split(o.base).join(o.origin).split(b).join(o.origin.replace(/\//g, '\\/')).split(host).join(new URL(o.origin).host);
      writeFileSync(file, text);
    } else writeFileSync(file, Buffer.from(await r.arrayBuffer()));
    files++;
  }
  return { pages, files, paths };
}
