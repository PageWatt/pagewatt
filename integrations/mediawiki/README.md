# PageWatt for MediaWiki

A MediaWiki extension that lets a public wiki's readers support it by lending a small, capped slice
of their browser's GPU instead of seeing ads. The first job is a **search by meaning** for the wiki,
built by its own readers' browsers.

What it does:

- Adds the PageWatt runner to article pages. Each reader is asked first (consent banner); nothing runs
  without a yes. A meter with Pause and Stop stays on screen while work may run, and work stops when
  the tab is hidden. Off on phones by default.
- Adds **Lend compute** to the footer, so readers who said no can change their mind.
- **Special:PageWattSitemap**: an XML sitemap of the wiki's 1,000 most recently changed public
  articles, for PageWatt's "search index from sitemap" job.
- **Special:PageWattSearch**: search by meaning, with the index the readers built. The query is
  embedded in the reader's browser; nothing typed there is sent to PageWatt.

Only **public** wikis get any of this: if anonymous users can't read the wiki, the extension does
nothing, and pages hidden from anonymous readers are never listed or given the runner. PageWatt jobs
only ever process content that anyone can already read.

## Requirements

- MediaWiki 1.41 or later.
- The wiki is readable without logging in, over https (`$wgCanonicalServer` starts with `https://`).

## Install

1. Copy this folder into your wiki as `extensions/PageWatt`.
2. At [dashboard.pagewatt.com](https://dashboard.pagewatt.com), log in, add your wiki's domain and
   verify it (DNS TXT record, or the file the dashboard shows at `/.well-known/pagewatt-verify.txt`).
   The dashboard then shows your **site id**.
3. Add to `LocalSettings.php`:

   ```php
   wfLoadExtension( 'PageWatt' );
   $wgPageWattSiteId = 'your-site-id';
   ```

4. In the dashboard, under **Search index from sitemap**, enter
   `https://your.wiki/index.php?title=Special:PageWattSitemap` and press **Build a search index from
   this sitemap**. Readers who say yes then build the index while they read.
5. Link the search page from the sidebar: edit `MediaWiki:Sidebar` and add
   `** Special:PageWattSearch|Search by meaning`.

To refresh the index after many edits, run step 4 again. Special:PageWattSearch keeps using the
current index until the new one is finished, then switches to it.

## Settings

| Setting | Default | |
|---|---|---|
| `$wgPageWattSiteId` | `''` | Site id from the dashboard. Empty: the extension does nothing. |
| `$wgPageWattCap` | `30` | Largest share of a reader's GPU used, in percent (5–100). CPU work is always capped at 30%. |
| `$wgPageWattSearchJob` | `'latest'` | Index used by Special:PageWattSearch: a job id, or `latest` for the newest one. |
| `$wgPageWattFooterLink` | `true` | Show **Lend compute** in the footer. |
| `$wgPageWattApi` | `https://api.pagewatt.com` | Platform API (change only for a self-hosted collector). |
| `$wgPageWattCdn` | `https://cdn.pagewatt.com` | Where `runner.js` and `search.js` come from. |

When the wiki has no work left, its readers' spare capacity goes where you choose in the dashboard
(Capacity tab): other sites' jobs (your wiki earns credits), open-data causes, or nowhere.
