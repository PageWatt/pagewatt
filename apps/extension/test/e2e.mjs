// The built extension and runner in a real browser, with a stand-in for the platform and a real model.
//   pnpm --filter @pagewatt/runner run build && pnpm --filter @pagewatt/extension run build && pnpm --filter @pagewatt/extension run e2e [browser.exe]
// Two sites (127.0.0.1 and localhost). The second site runs with Hugging Face unreachable: only the shared copy can serve.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const here = import.meta.dirname, root = join(here, '../../..'), ext = join(here, '../dist');
const exe = process.argv[2] ?? ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const job = JSON.parse(readFileSync(join(root, 'packages/spec/examples/embed-minilm.job.json'), 'utf8'));
const runner = readFileSync(join(root, 'packages/runner/dist/runner.js'));
const leases = [], submits = [];
let id = '';

const server = http.createServer(async (q, r) => {
  const path = new URL(q.url, 'http://x').pathname;
  let body = ''; for await (const c of q) body += c;
  const json = v => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(v)); };
  if (path === '/runner.js') { r.setHeader('content-type', 'text/javascript'); return r.end(runner); }
  if (path.endsWith('/info')) return json({ jobs: [{ id: 'j', name: job.name, task: job.task, preset: job.preset, tasks: 9, done: 0, model: job.model.id, dtype: job.model.dtype, bytes: job.model.bytes }] });
  if (path === '/v1/lease') {
    const b = JSON.parse(body); leases.push({ host: q.headers.host.split(':')[0], ...b });
    return json({ lease: `l${leases.length}`, expires: Date.now() + 180_000, job, backend: 'wasm', mode: 'own', tasks: [{ id: 't', input: 'The fox and the grapes.' }] });
  }
  if (path === '/v1/submit') { const s = { host: q.headers.host.split(':')[0], ...JSON.parse(body) }; if (s.results.length) submits.push(s); return json({ accepted: 1, rejected: 0 }); }
  r.setHeader('content-type', 'text/html');
  r.end(`<!DOCTYPE html><title>site</title><p>Article</p><script>// the banner's shadow root is closed: opened here so that the test can look inside
addEventListener('message', e => { if (e.data?.pagewatt) window.told = true; }); // the extension answered
const attach = Element.prototype.attachShadow; Element.prototype.attachShadow = function () { return attach.call(this, { mode: 'open' }); };</script><script src="/runner.js" data-site="test" data-api="http://${q.headers.host}" data-extension="${id}"></script>`);
});
await new Promise(ok => server.listen(0, ok));
// The browser's way out: a proxy that can cut Hugging Face off without restarting the browser.
const proxy = http.createServer((q, r) => r.writeHead(502).end()), tunnels = new Set();
let cut = false, refused = 0;
proxy.on('connect', (q, client) => {
  const [host, port] = q.url.split(':'), hf = /(^|\.)(huggingface\.co|hf\.co)$/.test(host);
  client.on('error', () => {});
  if (hf && cut) { refused++; return client.destroy(); }
  const up = net.connect(Number(port), host, () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); up.pipe(client).pipe(up); });
  up.on('error', () => client.destroy()); client.on('close', () => up.destroy());
  if (hf) tunnels.add(client);
});
await new Promise(ok => proxy.listen(0, '127.0.0.1', ok));
const port = server.address().port, profile = mkdtempSync(join(tmpdir(), 'pw-ext-'));

async function browser() {
  const p = spawn(exe, ['--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--no-first-run', `--user-data-dir=${profile}`, `--proxy-server=127.0.0.1:${proxy.address().port}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const gone = new Promise(ok => p.on('exit', ok)), waiting = new Map();
  let n = 0, buf = '';
  p.stdio[4].on('data', d => { buf += d; for (let i; (i = buf.indexOf('\0')) >= 0; buf = buf.slice(i + 1)) { const m = JSON.parse(buf.slice(0, i)); if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id); } } });
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { waiting.set(++n, m => (m.error ? no(new Error(`${method}: ${m.error.message}`)) : ok(m.result))); p.stdio[3].write(JSON.stringify({ id: n, method, params, sessionId }) + '\0'); });
  id = (await send('Extensions.loadUnpacked', { path: ext })).id;
  return {
    async open(url) {
      const { targetId } = await send('Target.createTarget', { url });
      await send('Target.activateTarget', { targetId }); // the runner works in visible tabs only
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const run = async expression => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
      await until(`${url} loads`, () => run(`document.readyState === 'complete' && location.href !== 'about:blank'`).catch(() => false));
      // The runner pauses in a hidden tab, and the browser may put another tab (the welcome page) in front at any time.
      const front = async () => { if (await run(`document.visibilityState`) === 'hidden') await send('Target.activateTarget', { targetId }); };
      return { run, front, close: () => send('Target.closeTarget', { targetId }) };
    },
    async close() { await Promise.race([send('Browser.close').catch(() => {}), gone]); await gone; }
  };
}
async function until(what, f, ms = 120_000) {
  const end = Date.now() + ms;
  for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) throw new Error(`timeout: ${what}`); await new Promise(ok => setTimeout(ok, 100)); }
}
const check = (what, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) process.exitCode = 1; };
const A = `http://127.0.0.1:${port}/`, B = `http://localhost:${port}/`;
const ui = `(document.querySelector('pagewatt-ui')?.shadowRoot?.textContent ?? '')`;
const choose = (b, settings) => b.open(`chrome-extension://${id}/popup.html`).then(async p => {
  await until('popup', () => p.run(`document.querySelector('[name=mode]:checked') !== null`));
  await p.run(`(() => { for (const [k, v] of Object.entries(${JSON.stringify(settings)})) { const e = document.querySelector('[name=mode]') && (k === 'mode' ? document.querySelector('[value=' + v + ']') : document.querySelector('[name=' + k + ']')); if (e.type === 'range') e.value = v; else e.checked = v !== false; } document.querySelector('.primary').click(); })()`);
  await until('saved', () => p.run(`document.getElementById('saved').textContent.startsWith('Saved')`));
  return p;
});
const siteFiles = `(async () => { let n = []; for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) if (r.url.startsWith('https://huggingface.co/')) n.push(r.url); return n.length; })()`;

let b;
try {
  b = await browser();
  let page = await b.open(A);
  await until('the request', () => page.run(`${ui}.includes('PageWatt')`));
  check('before any choice, the site asks and no work is requested', leases.length === 0 && await page.run(`document.querySelector('pagewatt-ui').shadowRoot.querySelector('[data-a=yes]') !== null`));
  await page.close();

  const popup = await choose(b, { mode: 'all', market: false, cap: 20 });
  page = await b.open(A);
  await until('work on the first site', async () => { await page.front(); return submits.some(s => s.host === '127.0.0.1'); });
  check('"lend on every website": the first site works without asking', submits[0].results[0].output !== undefined);
  check('only the chosen kinds of work, within the chosen limit', leases[0].accept.join() === 'exchange,platform' && leases[0].device.cap === 20);
  check('the meter is visible', await page.run(`document.querySelector('pagewatt-ui').shadowRoot.querySelector('[data-a=stop]') !== null`));
  const use = await until('the measured use', () => page.run(`(document.querySelector('pagewatt-ui').shadowRoot.querySelector('.use').textContent.match(/^(\\d+)%$/) ?? [])[1]`));
  check(`the meter is a small pill with the measured use (${use}%), within the limit`, Number(use) <= 21 && await page.run(`document.querySelector('pagewatt-ui').shadowRoot.querySelector('.card').offsetHeight < 45`));
  check('no consent is recorded for the site', await page.run(`localStorage.getItem('pagewatt:consent') === null`));
  check('the model is in the shared store, not in the site\'s', await page.run(siteFiles) === 0 && await popup.run(`chrome.storage.local.get(null).then(s => Object.keys(s).filter(k => k.startsWith('file:')).length)`) > 0);
  await popup.run(`chrome.storage.local.get('settings').then(s => chrome.storage.local.set({ settings: { ...s.settings, mode: 'ask' } }))`);
  await until('the open page stops', () => page.run(`PageWatt.state().lending === false`), 5000);
  check('turning it off stops an open page at once', await page.run(`localStorage.getItem('pagewatt:consent') === null`));
  await popup.run(`chrome.storage.local.get('settings').then(s => chrome.storage.local.set({ settings: { ...s.settings, mode: 'all' } }))`);
  await page.close();

  cut = true; tunnels.forEach(t => t.destroy());
  page = await b.open(B);
  check('(control) Hugging Face can\'t be reached any more', await page.run(`fetch('https://huggingface.co/robots.txt', { mode: 'no-cors', cache: 'no-store' }).then(() => false, () => true)`) && refused > 0);
  await until('work on the second site', async () => { await page.front(); return submits.some(s => s.host === 'localhost'); });
  const last = submits.find(s => s.host === 'localhost');
  check(`a second site runs the model with Hugging Face unreachable`, last.results[0].output !== undefined && await page.run(siteFiles) === 0);
  check('each site has its own contributor key', leases[0].contributor !== leases.find(l => l.host === 'localhost').contributor);
  await page.run(`PageWatt.stop()`);
  await page.close();
  const of = host => leases.filter(l => l.host === host).length, stopped = of('localhost'), others = submits.length;
  page = await b.open(B);
  const other = await b.open(A); // meanwhile another site does work again: the extension is on, and time has passed
  await until('work on the first site again', async () => { await other.front(); return submits.length > others; });
  check('a site where it was stopped stays stopped', of('localhost') === stopped && await page.run(`PageWatt.state().lending === false`));
  await page.run(`localStorage.clear()`);
  await page.close();
  await other.close();
  await choose(b, { mode: 'never' });
  const before = leases.length;
  page = await b.open(B);
  await until('the extension answers', () => page.run(`window.told === true`));
  check('"do not ask": no request and no work', leases.length === before && await page.run(`!document.querySelector('pagewatt-ui')?.shadowRoot?.querySelector('[data-a=yes]')`));
} catch (e) { console.error(`FAIL ${e.message}`); process.exitCode = 1; } finally {
  await b?.close(); server.close(); server.closeAllConnections(); proxy.close(); proxy.closeAllConnections(); tunnels.forEach(t => t.destroy());
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
