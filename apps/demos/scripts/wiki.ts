// Builds static/wiki: a static copy of a MediaWiki wiki that runs the PageWatt extension, for wiki.pagewatt.com.
//   node scripts/wiki.ts fetch   takes a snapshot of the articles (source/britannica-sea.json, from Wikisource)
//   node scripts/wiki.ts         builds the copy
// MediaWiki 1.43 (long-term support) runs in PHP compiled to WebAssembly (@php-wasm/node, nothing is installed) with an
// SQLite database and the extension from integrations/mediawiki. Its articles are entries of the 1911 Encyclopædia
// Britannica (public domain) about the sea and its lights. Every page is then saved as a file. The copy is a snapshot:
// nothing on it can be edited, and MediaWiki's own search, history and accounts are not part of it.
// The release is downloaded once (MW_RELEASE below, checked against its SHA-256) into the system's temporary folder.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createNodeFsMountHandler, loadNodeRuntime } from '@php-wasm/node';
import { PHP, PHPRequestHandler } from '@php-wasm/universal';
import { mirror } from './snapshot.ts';

const app = join(import.meta.dirname, '..'), source = join(app, 'source/britannica-sea.json'), out = join(app, 'static/wiki');
const origin = 'https://wiki.pagewatt.com', port = 9482, base = `http://127.0.0.1:${port}`;
const MW_RELEASE = { url: 'https://releases.wikimedia.org/mediawiki/1.43/mediawiki-1.43.15.tar.gz', sha256: 'f4fdbbbfce2ce703a84bc5d8c4f776f963b0b21a472861f5575a688afe803bf9', dir: 'mediawiki-1.43.15' };
const UA = { 'user-agent': 'PageWatt demo builder (https://pagewatt.com)' };

// ---- The articles ----
const TITLES = ['Lighthouse', 'Lantern', 'Lens', 'Fresnel, Augustin Jean', 'Smeaton, John', 'Stevenson, Robert', 'Bell Rock', 'Beacon', 'Buoy',
  'Fog', 'Signal', 'Semaphore', 'Harbour', 'Breakwater', 'Coast', 'Pilot', 'Navigation', 'Compass', 'Sextant', 'Latitude', 'Longitude',
  'Log', 'Knot', 'Sounding', 'Wreck'];
interface Article { title: string; paragraphs: string[] }

if (process.argv[2] === 'fetch') {
  const decode = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/\u200b/g, '').replace(/\s+/g, ' ').trim();
  const articles: Article[] = [];
  for (const title of TITLES) {
    const url = `https://en.wikisource.org/w/api.php?action=parse&prop=text&format=json&formatversion=2&disablelimitreport=1&page=${encodeURIComponent(`1911 Encyclopædia Britannica/${title}`)}`;
    const html = ((await (await fetch(url, { headers: UA })).json()) as { parse?: { text: string } }).parse?.text ?? '';
    // The paragraphs of the entry, without Wikisource's notice and its footnote markers.
    const paragraphs = [...html.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(m => decode(m[1]!.replace(/<style[\s\S]*?<\/style>|<sup[\s\S]*?<\/sup>|<math[\s\S]*?<\/math>|<span class="mwe-math[\s\S]*?<\/span><\/span>/g, '')))
      .filter(p => p.length > 40 && !/encyclopædia britannica disclaimer/i.test(p) && (p.match(/[a-z]/gi)?.length ?? 0) > p.length * 0.6);
    if (paragraphs.length) articles.push({ title, paragraphs }); else console.log(`  no text: ${title}`);
    await new Promise(r => setTimeout(r, 400));
  }
  writeFileSync(source, JSON.stringify({ source: 'Wikisource, 1911 Encyclopædia Britannica', fetched: new Date().toISOString().slice(0, 10), articles }, null, 1));
  console.log(`${articles.length} articles → source/britannica-sea.json`);
  process.exit(0);
}

// ---- MediaWiki, once per machine ----
async function mediawiki(): Promise<string> {
  const root = join(tmpdir(), 'pagewatt-mediawiki'), dir = join(root, MW_RELEASE.dir);
  if (existsSync(join(dir, 'index.php'))) return dir;
  mkdirSync(root, { recursive: true });
  const tar = join(root, 'release.tar.gz'), bytes = Buffer.from(await (await fetch(MW_RELEASE.url, { headers: UA })).arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== MW_RELEASE.sha256) throw new Error('MediaWiki release: SHA-256 does not match');
  writeFileSync(tar, bytes);
  execFileSync('tar', ['xzf', 'release.tar.gz'], { cwd: root });
  // The command-line installer stops on warnings; two do not apply here: SQLite without full-text search (the copy cannot
  // search anyway: PageWatt's search box takes its place) and the upload checks (uploads are off).
  const patch = (file: string, from: string, to: string) => { const f = join(dir, file), s = readFileSync(f, 'utf8'); if (!s.includes(from)) throw new Error(`patch: ${file}`); writeFileSync(f, s.replace(from, to)); };
  patch('maintenance/install.php', "$status = $installer->doEnvironmentChecks();\n\t\tif ( $status->isGood() ) {", "$status = $installer->doEnvironmentChecks();\n\t\tif ( $status->isOK() ) {");
  patch('includes/installer/Installer.php', '$status = $installer->checkPrerequisites();\n\t\t\tif ( !$status->isGood() ) {', '$status = $installer->checkPrerequisites();\n\t\t\tif ( !$status->isOK() ) {');
  return dir;
}

const { articles } = JSON.parse(readFileSync(source, 'utf8')) as { articles: Article[] };
const mw = await mediawiki(), data = mkdtempSync(join(tmpdir(), 'pagewatt-wiki-')), ext = join(app, '../../integrations/mediawiki');

async function newPhp(): Promise<PHP> {
  const php = new PHP(await loadNodeRuntime('8.3', { extensions: ['intl'], emscriptenOptions: { processId: 1 } }));
  php.mkdir('/mw'); await php.mount('/mw', createNodeFsMountHandler(mw));
  php.mkdir('/data'); await php.mount('/data', createNodeFsMountHandler(data));
  php.mkdir('/ext'); await php.mount('/ext', createNodeFsMountHandler(ext));
  return php;
}
async function cli(args: string[]) {
  const php = await newPhp(), r = await php.cli(['php', ...args], { cwd: '/mw' });
  const [out, err, code] = await Promise.all([r.stdoutText, r.stderrText, r.exitCode]);
  if (code !== 0) throw new Error(`${args.join(' ')}: exit ${code}\n${out.slice(-1500)}\n${err.slice(-1500)}`);
  return out;
}

// Links between entries: the first mention of another entry's title in a paragraph links to it.
const names = articles.map(a => ({ title: a.title, word: a.title.split(',')[0]!.trim() })).sort((a, b) => b.word.length - a.word.length);
function wikitext(a: Article): string {
  const linked = new Set<string>();
  const body = a.paragraphs.map(p => {
    for (const n of names) {
      if (n.title === a.title || linked.has(n.title)) continue;
      const re = new RegExp(`\\b(${n.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?)\\b`, 'i');
      if (re.test(p)) { p = p.replace(re, m => `[[${n.title}|${m}]]`); linked.add(n.title); }
    }
    return p.replace(/([[\]{}<>|]){2,}/g, m => m.startsWith('[[') || m.startsWith(']]') ? m : `<nowiki>${m}</nowiki>`);
  });
  return `${body.join('\n\n')}\n\n''From the [[wikisource:1911 Encyclopædia Britannica/${a.title}|1911 Encyclopædia Britannica]] (public domain), transcribed by Wikisource.''`;
}

const server = createServer();
try {
  console.log('installing MediaWiki');
  rmSync(join(mw, 'LocalSettings.php'), { force: true });
  await cli(['/mw/maintenance/run.php', 'install', '--dbtype=sqlite', '--dbpath=/data', '--dbname=wiki', `--server=${base}`, '--scriptpath=', '--lang=en',
    `--pass=${randomUUID()}${randomUUID()}`, '--confpath=/data', '--skins=Vector', 'The sea and its lights', 'Admin']);
  // MediaWiki reads LocalSettings.php from its own folder: a one-line file there loads this build's settings.
  writeFileSync(join(mw, 'LocalSettings.php'), "<?php require '/data/LocalSettings.php';\n");
  appendFileSync(join(data, 'LocalSettings.php'), `
# PageWatt demonstration (static copy): read-only, no accounts, no uploads.
$wgArticlePath = "/wiki/$1";
$wgDefaultSkin = "vector-2022";
$wgVectorResponsive = true;
$wgLogos = [ "icon" => "/resources/assets/mediawiki.png", "1x" => "/resources/assets/mediawiki.png" ];
$wgEnableUploads = false;
$wgGroupPermissions["*"]["edit"] = false;
$wgGroupPermissions["*"]["createaccount"] = false;
$wgRightsText = "Public domain"; $wgRightsUrl = "https://creativecommons.org/publicdomain/mark/1.0/"; $wgRightsIcon = "";
$wgExtensionDirectory = "/mw/extensions";
wfLoadExtension( "PageWatt", "/ext/extension.json" );
$wgPageWattSiteId = "wiki-pagewatt-com";
$wgPageWattCap = 30;
`);
  // The entries, a main page, the sidebar and a style sheet that hides what a static copy cannot do.
  const pages = join(data, 'pages'); mkdirSync(pages);
  const file = (title: string, text: string) => writeFileSync(join(pages, `${title}.wiki`), text);
  for (const a of articles) file(a.title, wikitext(a));
  file('Main Page', `This wiki is a static copy of a [[mw:MediaWiki|MediaWiki]] site that runs the PageWatt extension. Its ${articles.length} articles are entries of the 1911 ''Encyclopædia Britannica'' about lighthouses, signals and navigation, which are in the public domain.

Readers who agree lend part of their graphics processor while they read. The work builds a search index of the articles, which [[Special:PageWattSearch|the search page]] uses to find passages by meaning.

== Articles ==
${articles.map(a => `* [[${a.title}]]`).join('\n')}

== About this copy ==
The wiki was built with MediaWiki ${MW_RELEASE.dir.split('-')[1]} running in WebAssembly, and every page was then saved as a file. The PageWatt banner and the search page work as they do on a running wiki, because both run in the reader's browser. Editing, MediaWiki's own search, page histories and accounts are not part of the copy.`);
  file('Sidebar', '* navigation\n** mainpage|mainpage-description\n** Special:PageWattSearch|Search by meaning\n** https://pagewatt.com/demos/|Other demo sites\n** https://www.mediawiki.org/wiki/Extension:PageWatt|The PageWatt extension');
  file('Common.css', '/* A static copy: no editing, accounts, history or MediaWiki search. */\n#ca-talk, #ca-viewsource, #ca-edit, #ca-history, #ca-watch, #p-search, .vector-user-links, #p-tb, .vector-page-tools-landmark, #footer-places-privacy, #footer-places-about, #footer-places-disclaimers,\n/* Controls that need MediaWiki\'s scripts, which the copy leaves out. */\n.vector-appearance-landmark, .vector-column-end, .vector-pinnable-header-toggle-button, .page-Main_Page .firstHeading { display: none !important; }');
  // importTextFiles.php reads the title from the file name.
  // importTextFiles.php takes the title from the file name; the two pages of the MediaWiki: namespace get it as a prefix.
  const done = (s: string) => s.trim().split('\n').at(-1);
  console.log(done(await cli(['/mw/maintenance/run.php', 'importTextFiles', '--overwrite', '--summary=Imported', ...articles.map(a => `/data/pages/${a.title}.wiki`), '/data/pages/Main Page.wiki'])));
  console.log(done(await cli(['/mw/maintenance/run.php', 'importTextFiles', '--overwrite', '--summary=Imported', '--prefix=MediaWiki:', '/data/pages/Sidebar.wiki', '/data/pages/Common.css.wiki'])));

  // A local web server for the copy: /wiki/<title> goes to index.php, as with the usual rewrite rule.
  const handler = new PHPRequestHandler({ phpFactory: async () => newPhp(), documentRoot: '/mw', absoluteUrl: base, maxPhpInstances: 2,
    rewriteRules: [{ match: /^\/wiki\/(.*)$/, replacement: '/index.php?title=$1' }] });
  server.on('request', async (req, res) => {
    try {
      const r = await handler.request({ url: req.url!, method: 'GET', headers: { host: `127.0.0.1:${port}` } });
      res.writeHead(r.httpStatusCode, Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k, v.join(', ')])));
      res.end(Buffer.from(r.bytes));
    } catch (e) { res.writeHead(500); res.end(String(e)); }
  });
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r));

  // ResourceLoader's style sheets are saved under /load/<hash>.css; its scripts load more scripts by URL, which a
  // static copy cannot answer, so they are left out (the skin has a layout without JavaScript).
  const styles = new Map<string, string>();
  const lend = '<script>document.addEventListener("click",function(e){var a=e.target.closest&&e.target.closest(".pagewatt-lend");if(a){e.preventDefault();if(window.PageWatt)window.PageWatt.start();}});</script>';
  const r = await mirror({
    base, origin, out, start: ['/wiki/Main_Page', '/wiki/Special:PageWattSearch', '/wiki/Special:PageWattSitemap', '/resources/assets/mediawiki.png'],
    // Page actions (edit, history, old versions), the scripts behind them and the other namespaces have nothing to show in a static copy.
    skip: (path, query) => query !== '' || /^\/(index|api|rest|load|opensearch_desc)\.php/.test(path)
      || /^\/wiki\/(?!Special:PageWatt(Search|Sitemap)$)[^/]*:/i.test(decodeURIComponent(path)),
    page: (_, html) => html
      .replace(/<link rel="stylesheet" href="([^"]*\/load\.php\?[^"]+)"/g, (_, href: string) => {
        const u = href.replace(/&amp;/g, '&'), name = `/load/${createHash('sha1').update(u.split('?')[1]!).digest('hex').slice(0, 16)}.css`;
        styles.set(name, u); return `<link rel="stylesheet" href="${name}"`;
      })
      .replace(/<script async="" src="[^"]*\/load\.php\?[^"]*"><\/script>/g, '')
      .replace(/<link rel="(alternate|search|EditURI|edit|license)"[^>]*>\n?/g, '')
      .replace('</body>', `${lend}</body>`)
  });
  // The style sheets and the images and fonts they use.
  for (const [name, url] of styles) {
    let css = await (await fetch(new URL(url, base))).text();
    const assets = new Set([...css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map(m => m[1]!).filter(u => u.startsWith('/') && !u.startsWith('//')));
    for (const a of assets) {
      // Icons that ResourceLoader draws (load.php?…&image=…) are saved under a name of their own, like the style sheets.
      const drawn = a.replace(/&amp;/g, '&').startsWith('/load.php?');
      const res = await fetch(base + (drawn ? a.replace(/&amp;/g, '&') : a.split('?')[0]!));
      const p = drawn ? `/load/${createHash('sha1').update(a).digest('hex').slice(0, 16)}.${/svg/.test(res.headers.get('content-type') ?? '') ? 'svg' : 'png'}` : a.split('?')[0]!;
      if (res.ok) { const f = join(out, p); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, Buffer.from(await res.arrayBuffer())); }
      css = css.split(a).join(p);
    }
    mkdirSync(dirname(join(out, name)), { recursive: true });
    writeFileSync(join(out, name), css.split(base).join(origin));
  }
  console.log(`${r.pages} pages, ${r.files + styles.size} files → static/wiki`);
} finally {
  server.close();
  rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
process.exit(0);
