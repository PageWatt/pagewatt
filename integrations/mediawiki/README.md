# PageWatt for MediaWiki

This extension adds PageWatt to a public wiki. Readers who agree lend a limited part of their browser's
GPU, which is used to build a **semantic search index** of the wiki.

Features:

- The PageWatt runner is added to article pages. A banner asks each reader for consent before any work
  starts. A meter with pause and stop buttons remains on screen, and work stops when the tab is hidden.
  The runner is off on phones by default.
- A **Lend compute** link in the footer allows readers who refused to change their choice.
- **Special:PageWattSitemap**: an XML sitemap of the wiki's 1,000 most recently changed public
  articles, for PageWatt's "search index from sitemap" job.
- **Special:PageWattSearch**: semantic search with this index. Queries are processed in the reader's
  browser and are not sent to PageWatt.

The extension works only on **public** wikis. It has no effect if anonymous users cannot read the wiki,
and pages hidden from anonymous readers are not listed and do not receive the runner.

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
| `$wgPageWattCap` | `30` | Largest share of a reader's GPU used on a computer that is plugged in, in percent (5–100). CPU work is always capped at 30%. |
| `$wgPageWattCapBattery` | `15` | Largest share on a computer running on battery, in percent (5–100). Work stops below 30% battery. |
| `$wgPageWattBattery` | `true` | Computers lend while on battery. `false` pauses work until the computer is plugged in. |
| `$wgPageWattMobile` | `"on"` | Phones and tablets: `"on"` (also on battery, stopping below 50%), `"charging"` (only while charging) or `"off"` (never asked). |
| `$wgPageWattCapMobile` | `10` | Largest share on a phone or tablet, in percent (5–30). |
| `$wgPageWattMobileData` | `true` | Work runs on mobile data, with AI model downloads of at most 50 MB. `false` pauses work on mobile data. |
| `$wgPageWattSearchJob` | `'latest'` | Index used by Special:PageWattSearch: a job id, or `latest` for the newest one. |
| `$wgPageWattFooterLink` | `true` | Show **Lend compute** in the footer. |
| `$wgPageWattApi` | `https://api.pagewatt.com` | Platform API (change only for a self-hosted collector). |
| `$wgPageWattCdn` | `https://cdn.pagewatt.com` | Where `runner.js` and `search.js` come from. |

The Capacity tab of the dashboard determines the use of spare capacity when the wiki has no work of its
own. It can be used for other sites in exchange for credits, or left unused.
