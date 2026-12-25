=== PageWatt ===
Contributors: pagewatt
Tags: search, semantic search, ai, webgpu, privacy
Requires at least: 6.3
Tested up to: 6.9
Requires PHP: 7.4
Stable tag: 0.2.0
License: Apache-2.0
License URI: https://www.apache.org/licenses/LICENSE-2.0

Readers who agree lend a limited part of their browser's GPU, which builds a search by meaning for the site.

== Description ==

PageWatt lets the readers of a site lend part of the computing power of their device while they read. The work is done by small AI models that run in the browser. With this plugin, it builds a search index by meaning for the public pages of the site.

* A request is shown to each reader. Nothing runs before the reader accepts.
* A meter with pause and stop buttons stays visible, and work stops when the tab is hidden.
* The plugin adds the script only to published pages that anyone can read. Drafts, previews, private and password-protected content never receive it.
* The shortcode `[pagewatt_search]` adds a search box. Queries are processed in the reader's browser and are not sent to PageWatt.
* The shortcode `[pagewatt_lend]`, and an optional link in the footer, allow readers who refused to change their choice.

Sites with members-only content that is shown in part to other visitors can exclude those pages with the filter `pagewatt_is_public`.

== External services ==

The plugin requires a free account at pagewatt.com and uses the following services. It contacts none of them until a site id is entered.

* cdn.pagewatt.com serves the scripts `runner.js` and `search.js`, which the reader's browser loads on public pages.
* api.pagewatt.com tells the script which work is available. After consent, it sends tasks to the browser and receives the results, under a random key kept in the browser.
* huggingface.co and cdn.jsdelivr.net provide the AI models and their runtime, which the browser downloads after consent, or when the search box is used.

These servers receive the IP address of the reader, as any web server does. Terms of use: https://pagewatt.com/terms/. Privacy policy: https://pagewatt.com/privacy/.

== Installation ==

1. Install and activate the plugin.
2. Open Settings, PageWatt, and follow the four steps shown there: verify the domain, enter the site id, build the search index, add the search box to a page.

== Frequently Asked Questions ==

= Does anything run without the consent of the reader? =

No. The script shows a request, and computation starts only after the reader accepts. The choice can be changed at any time.

= Does it run on phones and tablets? =

Yes, by default, with at most 10% of the GPU and only on devices with WebGPU. On battery, work stops when the charge falls below 50%, and on mobile data each AI model may download at most 50 MB. A computer on battery uses at most 15%. Each of these can be changed in the settings, and a reader can choose "Only while charging" or "Only on Wi-Fi" in the meter. When a browser cannot report the battery or the connection, work runs.

= Does it work with a page cache? =

Yes. The script tag is the same for every visitor.

= Does it work on a private site? =

No. PageWatt processes only content that anyone can read.

== Changelog ==

= 0.2.0 =
* Settings for computers on battery, phones and tablets, and mobile data. Phones and tablets lend at most 10% by default.

= 0.1.0 =
* First version.
