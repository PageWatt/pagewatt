// Builds static/wordpress: a static copy of a WordPress site that runs the PageWatt plugin, for wordpress.pagewatt.com.
//   node scripts/wordpress.ts
// WordPress runs in WordPress Playground (PHP in WebAssembly, nothing is installed) with the plugin from
// integrations/wordpress, posts made of the chapters of Thoreau's Walden, a search page and an About page. Every page
// and asset is then saved as a file. The copy is a snapshot: nothing on it can be edited, and WordPress's own search,
// comments and administration are not part of it. Needs the network the first time, to download Playground and WordPress.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mirror, playground } from './snapshot.ts';
import { walden } from './texts.ts';

const app = join(import.meta.dirname, '..'), plugin = join(app, '../../integrations/wordpress/pagewatt');
const port = 9481, base = `http://127.0.0.1:${port}`, origin = 'https://wordpress.pagewatt.com';
const work = mkdtempSync(join(tmpdir(), 'pagewatt-wp-demo-'));
const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
const para = (s: string) => `<!-- wp:paragraph -->\n<p>${esc(s)}</p>\n<!-- /wp:paragraph -->`;

const chapters = walden();
writeFileSync(join(work, 'posts.json'), JSON.stringify(chapters.map(c => ({ slug: c.slug, title: c.title, content: [para(c.paragraphs[0]!), '<!-- wp:more -->\n<!--more-->\n<!-- /wp:more -->', ...c.paragraphs.slice(1).map(para)].join('\n\n') }))));
const about = [
  'This site is a static copy of a WordPress site that runs the PageWatt plugin. Its posts are the eighteen chapters of Walden, by Henry David Thoreau (1854), from the public-domain edition of Project Gutenberg.',
  'The site was built with WordPress Playground, which runs WordPress in WebAssembly, and every page was then saved as a file. The PageWatt banner and the search box work as they do on a running WordPress site, because both run in the reader\'s browser. Comments, WordPress\'s own search and the administration are not part of the copy.',
  'Readers who agree lend part of their graphics processor while they read. The work builds a search index of the chapters, which the Search page uses to find passages by meaning.'
].map(para).join('\n\n');
const search = '<!-- wp:paragraph -->\n<p>The search index of this site is built by readers who lend part of their graphics processor. A question finds the passages of Walden that are closest in meaning, even when they use other words.</p>\n<!-- /wp:paragraph -->\n\n<!-- wp:shortcode -->\n[pagewatt_search placeholder="Search Walden by meaning"]\n<!-- /wp:shortcode -->';

const setup = `<?php
require '/wordpress/wp-load.php';
update_option('blogname', 'Walden');
update_option('blogdescription', 'A WordPress site with the PageWatt plugin');
global $wp_rewrite; $wp_rewrite->set_permalink_structure('/%postname%/');
update_option('default_comment_status', 'closed');
update_option('posts_per_page', 18);
foreach (get_posts(array('post_type' => array('post', 'page'), 'post_status' => 'any', 'numberposts' => -1)) as $p) wp_delete_post($p->ID, true);
$posts = json_decode(file_get_contents('/data/posts.json'), true);
foreach ($posts as $i => $p) wp_insert_post(array('post_title' => $p['title'], 'post_name' => $p['slug'], 'post_content' => $p['content'], 'post_status' => 'publish',
  'post_date' => date('Y-m-d H:i:s', strtotime('2026-12-01 09:00') + (count($posts) - $i) * 3600), 'comment_status' => 'closed', 'ping_status' => 'closed'));
wp_insert_post(array('post_title' => 'Search', 'post_name' => 'search', 'post_type' => 'page', 'post_status' => 'publish', 'post_content' => file_get_contents('/data/search.html'), 'menu_order' => 1));
wp_insert_post(array('post_title' => 'About this site', 'post_name' => 'about', 'post_type' => 'page', 'post_status' => 'publish', 'post_content' => file_get_contents('/data/about.html'), 'menu_order' => 2));
update_option('pagewatt', PageWatt\\sanitize(array('site' => 'wordpress-pagewatt-com', 'verify' => '', 'cap' => '30', 'position' => 'bottom-right', 'job' => 'latest', 'link' => '1')));
flush_rewrite_rules();`;
writeFileSync(join(work, 'about.html'), about);
writeFileSync(join(work, 'search.html'), search);
writeFileSync(join(work, 'blueprint.json'), JSON.stringify({ steps: [{ step: 'activatePlugin', pluginPath: '/wordpress/wp-content/plugins/pagewatt/pagewatt.php' }, { step: 'runPHP', code: setup }] }));

if (process.argv[2] === "serve") { const s = playground([`--port=${port}`, `--mount-dir "${plugin}" /wordpress/wp-content/plugins/pagewatt`, `--mount-dir "${work}" /data`, `"--blueprint=${join(work, "blueprint.json")}"`], work); await s.ready; console.log("serving " + base); await new Promise(r => setTimeout(r, 170_000)); s.stop(); process.exit(0); }
const wp = playground([`--port=${port}`, `--mount-dir "${plugin}" /wordpress/wp-content/plugins/pagewatt`, `--mount-dir "${work}" /data`, `"--blueprint=${join(work, 'blueprint.json')}"`], work);
try {
  await wp.ready;
  const out = join(app, 'static/wordpress');
  const r = await mirror({
    base, origin, out, start: ['/', '/search/', '/about/', '/wp-sitemap.xml', '/wp-includes/css/dist/block-library/style.min.css'],
    // The administration, logins, feeds, the REST API, comments, search results and oEmbed have nothing to show in a static copy.
    skip: (path, query) => /^\/(wp-admin|wp-login\.php|wp-json|xmlrpc\.php|feed|comments)\b|\/feed\/?$|\/embed\/?$|^\/\?/.test(path) || /[?&](s|p|page_id|replytocom|rest_route)=/.test(query),
    // Links to what the copy does not have (feeds, the REST API, oEmbed discovery, the RSD and shortlinks) are removed.
    page: (_, html) => html.replace(/<link [^>]*(oembed|wp-json|xmlrpc|rss\+xml|atom\+xml|shortlink|EditURI|href=['"]\/\/127\.0\.0\.1['"])[^>]*>\n?/gi, '')
  });
  console.log(`${r.pages} pages, ${r.files} files → static/wordpress`);
} finally { wp.stop(); rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
