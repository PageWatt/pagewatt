// Runs the plugin in a real WordPress (WordPress Playground, PHP in WebAssembly: nothing is installed) and checks what it
// adds to each kind of page, its settings form and its removal.
//   node integrations/wordpress/test/e2e.mjs
// Needs the network the first time, to download Playground and WordPress.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const plugin = join(import.meta.dirname, '../pagewatt'), work = mkdtempSync(join(tmpdir(), 'pagewatt-wp-')), port = 9471, base = `http://127.0.0.1:${port}`;
// Pages of each kind, and a page that reports on what only PHP can see.
const setup = `<?php
require '/wordpress/wp-load.php';
update_option('blogname', 'Harbor "News" & Co');
update_option('permalink_structure', '/%postname%/'); flush_rewrite_rules();
foreach (array(array('open', 'publish', ''), array('secret', 'publish', 'pass'), array('members', 'private', ''), array('search', 'publish', '')) as $p)
  wp_insert_post(array('post_title' => $p[0], 'post_name' => $p[0], 'post_type' => 'page', 'post_status' => $p[1], 'post_password' => $p[2], 'post_content' => 'search' === $p[0] ? '[pagewatt_search placeholder="Find &quot;it&quot;"]' : 'Text'));
$bad = PageWatt\\sanitize(array('site' => 'x"><script>', 'verify' => '<b>', 'cap' => '900', 'position' => 'evil', 'job' => '../x', 'link' => '1', 'cap_mobile' => '80', 'mobile' => 'always', 'battery' => 'x'));
$odd = PageWatt\\sanitize('not an array');
update_option('pagewatt', PageWatt\\sanitize(array('site' => 'harbor-news', 'verify' => 'pagewatt-verify=abcDEF123456', 'cap' => '25', 'position' => 'center', 'job' => '', 'link' => '1', 'mobile' => 'charging', 'cap_mobile' => '12')));
wp_set_current_user(1);
require_once ABSPATH . 'wp-admin/includes/admin.php';
ob_start(); PageWatt\\settings_page(); $page = ob_get_clean();
file_put_contents('/wordpress/check.json', json_encode(array($bad, $odd, $page)));`;
writeFileSync(join(work, 'blueprint.json'), JSON.stringify({ steps: [{ step: 'activatePlugin', pluginPath: '/wordpress/wp-content/plugins/pagewatt/pagewatt.php' }, { step: 'runPHP', code: setup }] }));

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const server = spawn(`${npx} --yes @wp-playground/cli@3.1.71 server --port=${port} --mount-dir "${plugin}" /wordpress/wp-content/plugins/pagewatt "--blueprint=${join(work, 'blueprint.json')}" ${process.argv.slice(2).join(' ')}`, { shell: true, cwd: work, detached: process.platform !== 'win32' });
let log = '';
server.stdout.on('data', d => { log += d; }); server.stderr.on('data', d => { log += d; });
const stop = () => {
  try { if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' }); else process.kill(-server.pid); } catch { /* already stopped */ }
  try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* temporary folder */ }
};

let failed = 0;
const ok = (what, pass, seen = '') => { console.log(`${pass ? 'ok  ' : 'FAIL'} ${what}${pass ? '' : `: ${String(seen).slice(0, 400)}`}`); if (!pass) failed++; };
const get = async path => { const r = await fetch(base + path, { redirect: 'follow' }); return { status: r.status, type: r.headers.get('content-type') ?? '', text: await r.text() }; };
try {
  const t = Date.now();
  while (!/Ready|is running on/i.test(log)) {
    if (server.exitCode !== null || Date.now() - t > 240_000) throw new Error(`WordPress did not start:\n${log.slice(-2000)}`);
    await new Promise(r => setTimeout(r, 300));
  }
  const tag = (html, file) => html.match(new RegExp(`<script[^>]*${file}[^>]*>`))?.[0] ?? '';
  const open = await get('/open/'), runner = tag(open.text, 'runner\\.js');
  ok('a public page has the runner, deferred, with the settings', /defer/.test(runner) && /data-site="harbor-news"/.test(runner) && /data-cap="25"/.test(runner) && /data-position="center"/.test(runner), runner || open.text);
  ok('the tag carries the device rules', /data-mobile="charging"/.test(runner) && /data-cap-mobile="12"/.test(runner) && /data-cap-battery="15"/.test(runner) && /data-battery="on"/.test(runner) && /data-mobile-data="on"/.test(runner), runner);
  ok('the site name is escaped in the tag', /data-name="Harbor &quot;News&quot; &amp; Co"/.test(runner), runner);
  ok('the footer has the link', /class="pagewatt-lend"/.test(open.text));
  ok('the home page has the runner', tag((await get('/')).text, 'runner\\.js') !== '');
  for (const [what, path] of [['a password-protected page', '/secret/'], ['a private page', '/members/'], ['a missing page', '/?p=99999'], ['search results', '/?s=text'], ['the login page', '/wp-login.php']]) {
    const r = await get(path);
    ok(`${what} has neither the runner nor the link`, r.status < 500 && !/runner\.js|pagewatt-lend/.test(r.text), r.status);
  }
  const search = (await get('/search/')).text;
  ok('the shortcode adds the search box', /<pagewatt-search site="harbor-news" job="latest" api="https:\/\/api\.pagewatt\.com" placeholder="Find &quot;it&quot;">/.test(search) && tag(search, 'search\\.js') !== '', search.match(/<pagewatt-search[^>]*>/)?.[0]);
  const file = await get('/.well-known/pagewatt-verify.txt');
  ok('the verification file is served as text', file.status === 200 && file.text === 'pagewatt-verify=abcDEF123456\n' && file.type.startsWith('text/plain'), `${file.status} ${file.type} ${file.text}`);
  const map = await get('/wp-sitemap.xml');
  ok('WordPress has a sitemap for the index', map.status === 200 && /<sitemapindex/.test(map.text), map.status);
  const [bad, odd, page] = JSON.parse((await get('/check.json')).text);
  ok('invalid settings fall back to safe values', bad.site === '' && bad.verify === '' && bad.cap === 100 && bad.position === 'bottom-right' && bad.job === 'latest' && odd.site === '' && odd.cap === 30 && bad.cap_mobile === 30 && bad.mobile === 'on' && bad.battery === 'on' && odd.cap_mobile === 10, JSON.stringify([bad, odd]));
  ok('the settings page shows the saved values, the sitemap and a protected form', /value="harbor-news"/.test(page) && /value="25"/.test(page) && /<option value="center"\s+selected/.test(page) && /wp-sitemap\.xml/.test(page) && /_wpnonce/.test(page) && /type="submit"/.test(page), page);
  ok('the settings page needs an administrator', /wp-login|log in/i.test((await get('/wp-admin/options-general.php?page=pagewatt')).text));
  ok('no PHP error or warning', !/PHP (Fatal|Warning|Notice|Deprecated)[^\n]*pagewatt/i.test(log) && !/<b>(Warning|Notice|Fatal error)<\/b>/.test(open.text + search), log.match(/PHP [^\n]*/)?.[0]);
} catch (e) { console.log(`FAIL ${e.message}`); failed++; } finally { stop(); }
process.exit(failed ? 1 : 0);
