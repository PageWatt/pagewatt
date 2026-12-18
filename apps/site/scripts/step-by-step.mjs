// Generates apps/site/docs/step-by-step/**. Run from apps/site: node scripts/step-by-step.mjs .
// A walkthrough with `feature` is only built when that flag is on in src/features.ts; links, cards and
// previous/next to it are wrapped in <!--@if feature--> so flipping the flag needs no re-run.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SITE = process.argv[2];
const OUT = join(SITE, 'docs', 'step-by-step');
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const STYLE = `<style>
.sbs-meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:var(--pw-space-3);margin:var(--pw-space-4) 0}
.sbs-meta div{border:1px solid var(--pw-border);border-radius:var(--pw-radius-md);padding:var(--pw-space-3);background:var(--pw-bg-raised)}
.sbs-meta b{display:block;font-size:var(--pw-text-xs);text-transform:uppercase;letter-spacing:var(--pw-tracking-caps);color:var(--pw-text-muted);margin-bottom:4px}
.sbs-meta ul{margin:0;padding-left:1.1em}
.sbs-shot{border:1px solid var(--pw-border);border-radius:var(--pw-radius-lg);overflow:hidden;background:var(--pw-bg-raised);box-shadow:var(--pw-shadow-sm);margin:var(--pw-space-4) 0;font-size:13px}
.sbs-shot__bar{display:flex;gap:8px;align-items:center;padding:8px 12px;background:var(--pw-bg-sunken);border-bottom:1px solid var(--pw-border);color:var(--pw-text-muted);font-size:12px;overflow:hidden;white-space:nowrap}
.sbs-shot__bar i{width:9px;height:9px;border-radius:50%;background:var(--pw-border-strong);flex:none}
.sbs-shot__body{padding:14px 16px;display:grid;gap:10px}
.sbs-card{border:1px solid var(--pw-border);border-radius:var(--pw-radius-md);padding:10px 12px;display:grid;gap:6px;background:var(--pw-bg)}
.sbs-card h4{margin:0;font-size:14px}
.sbs-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.sbs-in{flex:1;min-width:140px;border:1px solid var(--pw-border-strong);border-radius:var(--pw-radius-sm);padding:5px 8px;color:var(--pw-text-muted);font-family:var(--pw-font-mono);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sbs-btn{display:inline-block;border:1px solid var(--pw-border-strong);border-radius:var(--pw-radius-sm);padding:5px 10px;font-weight:600;font-size:12px;background:var(--pw-surface)}
.sbs-btn--p{background:var(--pw-accent);color:var(--pw-on-accent);border-color:transparent;box-shadow:0 0 0 3px color-mix(in srgb,var(--pw-accent) 35%,transparent)}
.sbs-mut{color:var(--pw-text-muted);font-size:12px}
.sbs-pill{display:inline-block;border-radius:var(--pw-radius-pill);padding:1px 8px;font-size:12px;font-weight:600;background:var(--pw-accent-soft);color:var(--pw-accent-text)}
.sbs-check{border-left:3px solid var(--pw-ok);background:color-mix(in srgb,var(--pw-ok) 8%,transparent);padding:8px 12px;border-radius:0 var(--pw-radius-sm) var(--pw-radius-sm) 0;margin-top:8px}
.sbs-check::before{content:"You should now see: ";font-weight:600}
.sbs-flow{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:12px}
.sbs-flow span{border:1px solid var(--pw-border);border-radius:var(--pw-radius-sm);padding:6px 10px;background:var(--pw-bg)}
.sbs-flow em{font-style:normal;color:var(--pw-text-muted)}
.sbs-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:var(--pw-space-4);margin:var(--pw-space-4) 0 var(--pw-space-8)}
.sbs-cards .card h3{margin:6px 0}
</style>`;


// ---- figure helpers ----
const shot = (url, body) => `<figure class="sbs-shot" aria-label="Mock screenshot of ${esc(url)}"><div class="sbs-shot__bar" aria-hidden="true"><i></i><i></i><i></i><span>${esc(url)}</span></div><div class="sbs-shot__body">${body}</div></figure>`;
const card = (h, inner) => `<div class="sbs-card"><h4>${h}</h4>${inner}</div>`;
const row = (...a) => `<div class="sbs-row">${a.join('')}</div>`;
const inp = t => `<span class="sbs-in">${esc(t)}</span>`;
const btn = (t, p) => `<span class="sbs-btn${p ? ' sbs-btn--p' : ''}">${esc(t)}</span>`;
const mut = t => `<span class="sbs-mut">${t}</span>`;
const flow = (...a) => `<figure class="sbs-shot"><div class="sbs-shot__body"><div class="sbs-flow">${a.map((x, i) => (i ? '<em aria-hidden="true">&rarr;</em>' : '') + `<span>${x}</span>`).join('')}</div></div></figure>`;
const code = (lang, text) => `<div class="code"><div class="code__head"><span>${lang}</span></div><pre><code>${esc(text)}</code></pre></div>`;
const check = t => `<p class="sbs-check">${t}</p>`;
const D = 'dashboard.pagewatt.com';
const dash = '<a href="https://dashboard.pagewatt.com/">dashboard.pagewatt.com</a>';
const B = t => `<strong>${t}</strong>`;

// ---- the walkthroughs ----
// steps: [title, html]
const W = [
{ slug: 'search-box', aud: 'owners', title: 'Add a search box to my blog',
  get: 'A search box that understands meaning ("a story about patience"), built by your own readers.',
  fig: shot(D + '/sites/your-site', card('3. Search box', mut('Put this where the search box should appear:') + row(inp('<pagewatt-search site="…" job="latest">'), btn('Copy', true)))),
  time: '10 minutes, then a few hours of reader visits', need: ['A blog or website you can edit', 'A sitemap (most blogs have one at /sitemap.xml)', 'An email address'],
  steps: [
   ['Open the dashboard', `<p>Go to ${dash}. Type your email and press ${B('Email me a login link')} (or ${B('Continue with GitHub')} / ${B('Continue with Google')}).</p>`],
   ['Open the link in your email', '<p>It logs you in. No password to remember.</p>' + check('the page "Add a site".')],
   ['Type your domain', `<p>In ${B('Add a site')}, type your domain, like <code>myblog.com</code> (no https://). Press ${B('Add site')}.</p>`],
   ['Prove the site is yours', `<p>The dashboard shows ${B('Verify that you own …')}. Pick one way: add the <code>TXT</code> record it shows at your domain host (DNS is the address book of the internet), <em>or</em> upload the small file it shows. Then press ${B('Check now')}.</p>` + check('a card called "1. Install". If not, wait 5 minutes (DNS is slow) and press Check now again.')],
   ['Put one line on every page', `<p>In ${B('1. Install')}, press ${B('Copy')}. Paste the line into your site template, just before <code>&lt;/head&gt;</code>. It looks like this:</p>` + code('html', '<script src="https://cdn.pagewatt.com/runner.js" data-site="your-site-id" defer></script>') + '<p>On WordPress, use a "header scripts" plugin. On Ghost: Settings, Code injection, Site header.</p>'],
   ['Start the index', `<p>In ${B('2. Workload')}, check the address shows your sitemap. Press ${B('Build a search index from this sitemap')}.</p>` + check('a job called search-index, first "preparing" (PageWatt reads your pages), then "active".')],
   ['Wait for readers', '<p>Readers who press yes in the banner do the work, a few passages each. Watch <em>tasks done</em> go up. Few readers? Press ' + B('Get outside help') + ' on the job to spend credits.</p>'],
   ['Add the box', `<p>In ${B('3. Search box')}, press ${B('Copy')}. Paste it on your search page, or in a sidebar widget.</p>` + code('html', '<script src="https://cdn.pagewatt.com/search.js" defer></script>\n<pagewatt-search site="your-site-id" job="latest"></pagewatt-search>') + '<p><code>job="latest"</code> always uses your newest index, so you never paste it again.</p>' + check('a search box. Type a question. Until the index is finished, keyword matching fills in.')],
  ],
  problems: [['"Check now" says not verified', 'DNS changes can take up to an hour. Or use the file method: it works at once.'], ['Nobody sees the banner', 'The banner only shows when there is work. Start the index first, then open your site in a new tab.'], ['Search finds nothing', 'The index may still be "preparing" or have zero verified tasks. Keyword results still show.']],
  next: [['keep-index-fresh', 'Keep the index up to date'], ['ad-free-option', 'Give readers an ad-free option']] },

{ slug: 'podcast-transcripts', aud: 'owners', title: 'Get transcripts of my podcast',
  get: 'The text of every episode, in your podcast\'s language, written by your listeners\' browsers.',
  fig: shot(D + '/sites/your-site', card('Transcribe audio', row(mut('◉ My podcast feed (RSS)'), mut('○ A list of MP3 files')) + inp('https://mypodcast.com/feed.xml') + row(mut('Language: English (Moonshine tiny, 80 MB)'), btn('Transcribe', true)))),
  time: '5 minutes, then reader visits', need: ['A verified site (steps 1 to 5 of <a href="../search-box/">the search box walkthrough</a>)', 'Your podcast feed on your own domain, or MP3 files on your domain'],
  steps: [
   ['Open your site', `<p>On ${dash}, in your sites list, press ${B('Open')}.</p>`],
   ['Pick the audio job', `<p>In ${B('2. Workload')}, press ${B('Transcribe audio')}.</p>`],
   ['Say where the episodes are', `<p>Leave ${B('My podcast feed (RSS)')} selected and paste your feed address. The audio can live on your podcast host: the feed, on your verified domain, proves the episodes are yours. Pick how many of the newest ${B('Episodes')} to do.</p>` + code('text', 'https://mypodcast.com/feed.xml') + `<p>No feed? Choose ${B('A list of MP3 files')}: one MP3 per line on your domain, then, after a space, the page where the episode is published.</p>`],
   ['Pick the language', `<p>${B('Language')}: the menu lists the measured languages first, each with its quality: English (small, fast model), then Chinese, Hindi, Spanish, French, Arabic, Bengali, Portuguese, Russian, Urdu, Indonesian, German, Japanese, Italian, Korean, Turkish and Vietnamese (Whisper small, bigger and slower). Quality per language: <a href="/docs/transcription/#languages">Transcription guide</a>.</p><p>Other languages: choose ${B('Other language (code)')} and type the language's Whisper code (for example <code>pl</code> for Polish, <code>nl</code> for Dutch). Any language Whisper supports works; quality not measured yet.</p>`],
   ['Press Transcribe', `<p>Press ${B('Transcribe')}. Long files are cut into 30-second pieces; each reader only downloads their piece.</p>` + check('a new job in the Workload table.')],
   ['Get the text', `<p>When pieces are done, press ${B('Transcript')} on the job. Or open this address (replace the two ids):</p>` + code('text', 'https://api.pagewatt.com/v1/sites/your-site-id/jobs/your-job-id/transcript') + check('the text of each episode, in order.')],
  ],
  problems: [['"feed: an https URL on …"', 'The feed itself must be on your verified domain. If only your podcast host serves the feed, publish a copy of it on your own domain (many hosts and CMS plugins can), or use the MP3 list.'], ['"no episode audio is on a public https address"', 'Audio must be plain https on a public host (no IP addresses, no passwords, no custom ports).'], ['Languages other than English are slow', 'Whisper small is 300 MB and about a third as fast as the English model; readers on phones skip it. Use Speed up (paid) or Get outside help.'], ['The transcript is poor', 'Some languages are only drafts (see the quality column in the menu). Review before publishing.']],
  next: [['tag-articles', 'Tag every episode page with a topic'], ['buy-compute', 'Pay for faster work']] },

{ slug: 'alt-text', aud: 'owners', feature: 'images', title: 'Add alt text to my images',
  get: 'A one-line description for every image that has none, so screen readers (and search engines) know what it shows.',
  fig: shot(D + '/sites/your-site', card('Alt text, OCR and image search', row(mut('Job:'), inp('Alt text, short (one line per image)')) + row(mut('☑ Only images with no alt attribute'), btn('Describe the images', true)))),
  time: '5 minutes, then reader visits', need: ['A verified site with the runner installed', 'Your sitemap', 'Images on https'],
  steps: [
   ['Open your site', `<p>On ${dash}, press ${B('Open')}. In ${B('2. Workload')}, press ${B('Alt text, OCR and image search')}.</p>`],
   ['Pick the job', `<p>${B('Job')}: ${B('Alt text, short (one line per image)')}. For long descriptions (charts, diagrams), choose the detailed one.</p>`],
   ['Leave the box ticked', `<p>${B('Only images with no alt attribute')} skips images that already have alt text. Images with <code>alt=""</code> are decorative on purpose and are left alone.</p>`],
   ['Press Describe the images', '<p>PageWatt reads your pages and lists their images (up to 50 per page, 5,000 per job).</p>' + check('a job in the Workload table. Images on another host that blocks cross-origin reads are listed as skipped.')],
   ['Get the alt text', `<p>When images are done, press ${B('Alt text export')} on the job: image address → alt text.</p>`],
   ['Review, then apply', '<p>Read them before publishing: small models can be wrong about details. Paste them into your CMS media library, or apply the export with a script.</p>'],
  ],
  problems: [['Many images skipped', 'Your image host does not allow cross-origin reads (CORS). Allow it for GET on images, or serve images from your own domain.'], ['Descriptions are vague', 'Try the detailed job for complex images.']],
  next: [['ocr', 'Get the text of scanned pages'], ['https://pagewatt.com/docs/images/', 'Images reference']] },

{ slug: 'ocr', aud: 'owners', feature: 'images', title: 'Get the text of scanned pages (OCR)',
  get: 'The text inside scanned pages, posters and images of text on your site, so it can be searched and read aloud.',
  fig: flow('Scanned image on your page', 'Reader\'s browser reads the text (OCR)', 'Text per image, ready to publish or index'),
  time: '5 minutes, then reader visits', need: ['A verified site with the runner installed', 'Your sitemap', 'Scans published as images on your pages'],
  steps: [
   ['Open your site', `<p>On ${dash}, press ${B('Open')}. In ${B('2. Workload')}, press ${B('Alt text, OCR and image search')}.</p>`],
   ['Pick OCR', `<p>${B('Job')}: ${B('OCR (text of scanned pages and images of text)')}.</p>`],
   ['Untick the box', `<p>Untick ${B('Only images with no alt attribute')} so every scan is read, even ones with a short alt text.</p>`],
   ['Press Describe the images', check('a job in the Workload table.')],
   ['Get the text', `<p>Press ${B('Results')} or ${B('JSONL')} on the job: one line per image, with its address and its text.</p>`],
  ],
  problems: [['Text is jumbled', 'OCR works best on clean, straight scans at a readable size. Very small or handwritten text is hard.'], ['Scans are PDFs', 'Only images on your pages are read today; publish page images (JPEG, PNG, WebP) alongside the PDF.']],
  next: [['alt-text', 'Add alt text to my images'], ['search-box', 'Make the text searchable']] },

{ slug: 'tag-articles', aud: 'owners', feature: 'prompts', title: 'Tag every article with a topic',
  get: 'Each page gets one topic from your list ("recipes", "travel", "politics"), picked by a small AI model in readers\' browsers.',
  fig: shot(D + '/sites/your-site', card('Run a prompt over your pages', row(mut('Or start from'), inp('Classify into your labels')) + row(mut('Output: One label from a list')) + inp('recipes, travel, politics') + row(btn('Run preview'), btn('Start the prompt job', true)))),
  time: '10 minutes, then reader visits', need: ['A verified site with the runner installed', 'Your sitemap', 'A short list of topics'],
  steps: [
   ['Open your site', `<p>On ${dash}, press ${B('Open')} next to your site.</p>`],
   ['Pick the prompt job', `<p>In ${B('2. Workload')}, press ${B('Run a prompt')}.</p>`],
   ['Start from the template', `<p>In ${B('Or start from')}, choose ${B('Classify into your labels')}.</p>` + check('an instruction already written, and Output set to "One label from a list".')],
   ['Type your topics', `<p>In ${B('Labels (comma separated)')}, type 3 to 10 short topics:</p>` + code('text', 'recipes, travel, politics, science, sport')],
   ['Try it on 3 pages first', `<p>Open ${B('Preview on up to 3 pages, in this browser')}. Paste 1 to 3 of your article addresses, one per line. Press ${B('Run preview')}. The first time, your browser downloads the model (290 MB, then cached). Needs Chrome or Edge with WebGPU.</p>` + check('a small table: each page and the topic picked.')],
   ['Fix the list if needed', '<p>Wrong topics? Make labels clearer ("home cooking" instead of "food") and preview again. Answers outside your list are never stored: they are retried.</p>'],
   ['Start it', `<p>Check the sitemap address under the form, then press ${B('Start the prompt job')}.</p>` + check('a job called topics in the Workload table.')],
   ['Get the results', `<p>When pages are done, press ${B('Results')} or ${B('JSONL')} on the job: one line per page, with its address and its topic.</p>`],
   ['Optional: save it', `<p>Press ${B('Save as a recipe')}, give it a name. Your team can start the same job from ${B('Or start from')} → ${B('Your recipes')}.</p>`],
  ],
  problems: [['Preview says no WebGPU', 'Use a recent Chrome or Edge on a computer. Readers whose GPU lacks WebGPU or 16-bit math (shader-f16) skip this job.'], ['Some pages get odd topics', 'Small models make mistakes. Check a sample before publishing tags on your site.']],
  next: [['own-task', 'Write my own task in plain words'], ['keep-index-fresh', 'Tag new articles automatically']] },

{ slug: 'own-task', aud: 'owners', feature: 'prompts', title: 'Write my own task in plain words',
  get: 'Describe a job in a sentence ("rate how beginner-friendly each article is, 1 to 5, and say why") and run it on every page.',
  fig: shot(D + '/sites/your-site', card('Run a prompt over your pages', mut('Describe what you want') + row(inp('Summarize each article in one sentence'), btn('Propose a job', true)) + mut('Instruction · Output · Max tokens · Model'))),
  time: '10 minutes', need: ['A verified site with the runner installed', 'Public pages only: anything a reader\'s browser processes, the reader can see'],
  steps: [
   ['Open your site', `<p>On ${dash}, press ${B('Open')} next to your site. In ${B('2. Workload')}, press ${B('Run a prompt')}.</p>`],
   ['Say what you want', `<p>In ${B('Describe what you want')}, write one sentence: what to do with each page, and what should come out.</p>` + code('text', 'rate how beginner-friendly each article is 1-5 and say why') + `<p>Press ${B('Propose a job')}.</p>` + check('the Instruction box filled in, and an Output type picked for you. Nothing was sent anywhere: the proposal is made by simple rules in your browser.')],
   ['Read the instruction', `<p>The ${B('Instruction')} is what the model reads for each page. <code>{text}</code> is replaced by the page text, <code>{title}</code> by its title, <code>{url}</code> by its address. Change the words freely.</p>`],
   ['Pick the output', `<p>${B('Output')}: ${B('Text')} (free text), ${B('One label from a list')} (pick from your labels), or ${B('JSON fields')} (a small form, like <code>{"score": 1-5, "why": "…"}</code>). Labels and JSON are checked strictly.</p>`],
   ['Pick the model', `<p>${B('Model')}: the default runs Qwen2.5 0.5B (290 MB, about 14 tokens/s on an integrated laptop GPU) and, on readers' devices that fit it, Qwen2.5 1.5B (880 MB, about 7 tokens/s, better answers). The other choice runs the 1.5B only. Both are multilingual and run on WebLLM; each reader's browser downloads its model once.</p>`],
   ['Preview on 3 pages', `<p>Open ${B('Preview on up to 3 pages, in this browser')}, paste up to 3 page addresses, press ${B('Run preview')}.</p>` + check('a table with each page, its result and how long it took. That is exactly what readers will produce.')],
   ['Start it', `<p>Press ${B('Start the prompt job')}. Tick ${B('Keep it running')} first if new pages should be processed automatically (see <a href="../keep-index-fresh/">Keep my site index up to date</a>).</p>`],
  ],
  problems: [['Results ramble or are wrong', 'Make the instruction shorter and more exact, lower Max tokens, or switch to "One label from a list". Small models are good at drafts and labels, not facts.'], ['Never put private information in a prompt', 'Prompts and results are public data: readers can see them.']],
  next: [['tag-articles', 'Tag every article with a topic'], ['https://pagewatt.com/docs/prompts/', 'Prompt jobs reference']] },

{ slug: 'keep-index-fresh', aud: 'owners', feature: 'perpetualJobs', title: 'Keep my site index up to date automatically',
  get: 'PageWatt checks your sitemap on a schedule and processes only new or changed pages. The search box uses the result by itself.',
  fig: flow('Every 24 hours', 'PageWatt reads your sitemap again', 'New and changed pages only', 'Search box and results stay current'),
  time: '5 minutes', need: ['A verified site', 'A sitemap with <code>&lt;lastmod&gt;</code> dates (most blogs have them)', 'For the search index: an API key'],
  intro: '<p class="note">Prompt jobs (summaries, tags, your own task) have a dashboard checkbox. For the search index it is one API call.</p>',
  steps: [
   ['Prompt jobs: tick the box', `<p>Your site, ${B('2. Workload')}, ${B('Run a prompt')}. Before you press ${B('Start the prompt job')}, tick ${B('Keep it running')} and choose how often (every 6 to 720 hours; 24 is a good start).</p>` + check('the job stays "running" after it catches up, and grows when you publish.')],
   ['Search index: make an API key', `<p>Your site page, ${B('API keys')}, label <code>index</code>, ${B('Create API key')}. Copy it: it is shown once.</p>`],
   ['Search index: one call', code('sh', 'curl -X POST https://api.pagewatt.com/v1/sites/your-site-id/jobs/from-sitemap \\\n  -H "Authorization: Bearer pw_..." -H "content-type: application/json" \\\n  -d \'{"watchHours": 24}\'') + check('a search-index job that stays running and picks up new pages.')],
   ['Use "latest" in your search box', '<p>The dashboard\'s search box snippet already says <code>job="latest"</code>, so nothing to change on your pages.</p>'],
   ['Optional: be told about each run', `<p>Your site page, ${B('Webhook')}, paste a URL you own, press ${B('Set webhook')}, then ${B('Send a test')}.</p>`],
  ],
  problems: [['Pages are processed again every time', 'Your sitemap has no lastmod dates, so PageWatt cannot tell what changed. Add them (most CMS plugins can).'], ['401 error', 'The key is wrong or revoked. Keys only work on their own site.']],
  next: [['search-box', 'Back to the search box'], ['https://pagewatt.com/docs/perpetual-jobs/', 'Perpetual jobs reference']] },

{ slug: 'buy-compute', aud: 'buyers', title: 'Buy compute for a public dataset',
  get: 'Thousands of browsers embed or transcribe public data for you, paid by the hour, with signed receipts.',
  fig: shot(D + '/buy', card('New order', row(mut('Job: Embed text'), inp('dickens-index')) + inp('{"ref": "https://www.gutenberg.org/ebooks/98", "input": "It was the best…"}') + row(mut('Max price · Budget $ · Deadline'), btn('Sign and send', true)))),
  time: '20 minutes', need: ['Public data only (anyone can read it)', 'A payment card'],
  steps: [
   ['Open Buy compute', `<p>Log in at ${dash}. In the top menu, press ${B('Buy compute')}.</p>`],
   ['Become a buyer', `<p>Type your name or organization. Press ${B('Become a buyer')}.</p>`],
   ['Add a card', `<p>Top menu ${B('Billing')}, then ${B('Add a card on Stripe')}. Stripe keeps the card; PageWatt never sees it.</p>` + check('"Card:" with your card\'s brand and last four digits.')],
   ['Make a signing key', `<p>Back in ${B('Buy compute')}, under ${B('Signing keys')}, type a label like <code>laptop</code>, press ${B('Create a key')}. Your browser downloads a key file. Keep it safe: it places orders in your name.</p>`],
   ['Fill in the order', `<p>Under ${B('New order')}: pick the ${B('Job')} (embed or transcribe), give it a short name, paste your inputs (one JSON line per item, each with the public page it comes from).</p>` + code('json', '{"ref": "https://www.gutenberg.org/ebooks/98", "input": "It was the best of times, it was the worst of times..."}')],
   ['Set price and budget', `<p>${B('Max price')}: the most you pay per unit (look at ${B('Market')} for the last price). ${B('Budget $')}: the most you spend in total.</p>`],
   ['Sign and send', `<p>Choose your key file in ${B('Your key file')}. Press ${B('Sign and send')}.</p>` + check('your order in "Orders", maybe "in review" (first orders are checked by a human).')],
   ['Watch it fill', '<p>Open the order. Spend, tasks done and hourly receipts appear as work is verified.</p>'],
  ],
  problems: [['Order refused', 'A sample page could not be fetched anonymously, or the text is not on the page. Only public pages are allowed.'], ['Nothing fills', 'Your max price is under the sellers\' floor. Look at the order book on Market.']],
  next: [['verify-receipt', 'Verify a receipt'], ['https://pagewatt.com/docs/tutorials/first-order/', 'Order from a script']] },

{ slug: 'sell-capacity', aud: 'owners', title: 'Sell my site\'s spare capacity',
  get: 'When your own jobs are done, readers who agreed work for paying buyers, and you earn the price.',
  fig: shot(D + '/sites/your-site', card('Sell idle capacity', `<span><span class="sbs-pill">not selling</span></span>` + row(mut('Lowest price'), inp('0.04'), mut('USD per reference hour'), btn('Start selling', true)))),
  time: '5 minutes', need: ['A verified site with the runner installed', 'Owner or admin role'],
  steps: [
   ['Open your site', `<p>${dash}, press ${B('Open')} on the site.</p>`],
   ['Find the card', `<p>Scroll to ${B('Sell idle capacity')}. It shows the last price the market cleared at.</p>`],
   ['Set your lowest price', '<p>Type the least you accept, in dollars per <em>reference hour</em> (one hour of work on a common laptop graphics chip). You are paid the market price, never less than yours.</p>'],
   ['Press Start selling', check('the badge "selling" and your price.')],
   ['Pick what happens to leftovers', `<p>In ${B('Capacity and credits')}: ${B('Bank it')} (earn credits for your own jobs later), or turn it off.</p>`],
  ],
  problems: [['Earnings stay at zero', 'No buyer bid at your price, or few readers said yes. Lower the price or check the Market page.']],
  next: [['get-paid', 'Get paid with Stripe']] },

{ slug: 'get-paid', aud: 'owners', title: 'Get paid (Stripe payouts)',
  get: 'Money from sold capacity lands in your bank every Monday, through Stripe.',
  fig: shot(D + '/billing', card('Getting paid', row(mut('Country'), inp('France'), btn('Set up payouts with Stripe', true)) + mut('Earned · Paid by buyers · Ready to send · Sent'))),
  time: '10 minutes', need: ['Selling switched on', 'Your bank details and ID, for Stripe'],
  steps: [
   ['Open Billing', `<p>Top menu, ${B('Billing')}.</p>`],
   ['Pick your country', `<p>In ${B('Getting paid')}, choose your ${B('Country')}.</p>`],
   ['Press Set up payouts with Stripe', '<p>Stripe opens. Fill in who you are and your bank. PageWatt never holds your money: Stripe does.</p>'],
   ['Come back', `<p>Stripe sends you back to Billing.</p>` + check('"payouts on" and Open your Stripe dashboard. If it says "setup not finished", press Continue setup.')],
   ['Wait for Monday', '<p>Payouts go out every Monday, for work buyers have paid and that is past the dispute window.</p>'],
  ],
  problems: [['"Ready to send" stays at zero', 'Buyers are charged hourly; money waits out the dispute window before it is sent.']],
  next: [['verify-receipt', 'Check your receipts']] },

{ slug: 'team', aud: 'companies', title: 'Invite my team and share a site',
  get: 'Colleagues log in with their own email, with a role; a partner organization can work on one site.',
  fig: shot(D + '/org/members', card('Invite a member', inp('name@example.com') + row(mut('Role: Owner · Admin · Developer · Billing · Viewer'), btn('Send invitation', true)))),
  time: '5 minutes', need: ['Owner or admin role'],
  steps: [
   ['Open Organization', `<p>Top menu, ${B('Organization')}. Tab ${B('Members')}.</p>`],
   ['Press Invite member', '<p>Type the email. Pick a role: <em>Viewer</em> looks, <em>Developer</em> runs jobs and keys, <em>Billing</em> handles money, <em>Admin</em> does almost everything.</p>'],
   ['Press Send invitation', '<p>If the dashboard says no email was sent, copy the link it shows and send it yourself. Links work once, for 7 days, only for that address.</p>' + check('the person under "Pending invitations".')],
   ['Share one site with another organization', `<p>On your site page, find ${B('Sharing')}. Type one of: the other organization's ID (they press ${B('Copy')} next to it on their Organization page), the name of another organization <em>you</em> belong to, or the email of someone at the other organization. Pick ${B('Viewer')} or ${B('Developer')}, press ${B('Share')}.</p>` + check('with an ID or your own organization\'s name: the organization in the list at once. With an email: a note that they can accept the offer.')],
   ['They accept (email only)', `<p>They log in with that email, choose the organization to add it to, open ${B('Organization')} → ${B('Shared sites')} and press ${B('Accept')}. For privacy, PageWatt never tells you whether the email has an account.</p>`],
  ],
  problems: [['They see nothing', 'They must log in with the exact invited email.'], ['"none of your organizations has this name"', 'Names only find organizations you are a member of. For someone else\'s, use its ID or an email.']],
  next: [['keep-index-fresh', 'Automate jobs with API keys']] },

{ slug: 'two-factor', aud: 'companies', title: 'Turn on two-factor authentication (and require it for my team)',
  get: 'Logging in also needs a 6-digit code from an app on your phone, so a stolen inbox is not enough.',
  fig: shot(D + '/security', card('Two-factor authentication', mut('Scan this QR code with your authenticator app, then type the 6-digit code.') + row(inp('123 456'), btn('Turn on', true)))),
  time: '5 minutes', need: ['Your phone with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy, Aegis…)'],
  steps: [
   ['Open Account security', `<p>In ${dash}, click your email address at the top right. The page is called ${B('Account security')}.</p>`],
   ['Press Set up an authenticator app', '<p>A square QR code appears, with a key under it.</p>'],
   ['Scan the QR code', '<p>On your phone, open the authenticator app, press <b>+</b> (add account), and point the camera at the code. No camera? Choose "enter a key" and type the key shown.</p>' + check('a "PageWatt" line in the app, with 6 digits that change every 30 seconds.')],
   ['Type the 6 digits and press Turn on', '<p>Use the newest code. If it is refused, check that your phone\'s clock is set automatically.</p>'],
   ['Save the 10 recovery codes', `<p>Press ${B('Download .txt')} or ${B('Copy')} and keep them somewhere safe (a password manager). Each code logs you in once if you lose your phone.</p>` + check('"Two-factor authentication: On".')],
   ['Next login', '<p>After the email link (or GitHub, Google), type the code from the app. Tick "Trust this device for 30 days" on your own computer to skip it there.</p>'],
   ['Require it for everyone (owners and admins)', `<p>${B('Organization')} → ${B('Settings')} → ${B('Two-factor authentication')}: tick "Require two-factor authentication for all members", pick a grace period (for example 7 days), press ${B('Save')}. Members without it see a banner, then can only set it up until they do. The ${B('Members')} tab shows who has it.</p>`],
  ],
  problems: [['I lost my phone', 'Log in with a recovery code, then turn 2FA off and on again with your new phone.'], ['I lost my phone and my codes', 'Ask an owner of your organization: Members → Reset 2FA. If you are the only owner, contact the platform admin.'], ['"Too many wrong codes"', 'Wait 10 minutes. After 5 wrong codes PageWatt pauses, to stop guessing.']],
  next: [['team', 'Invite my team'], ['delete-account', 'Delete my account or organization']] },

{ slug: 'delete-account', aud: 'companies', title: 'Download my data, then delete my account or organization',
  get: 'A copy of everything PageWatt holds about you, then a clean exit. 30 days to change your mind.',
  fig: shot(D + '/security', card('Danger zone', row(mut('Delete my account: you leave every organization.'), btn('Delete account…')))),
  time: '5 minutes', need: ['Owner role (to delete an organization)', 'Your authenticator app, if 2FA is on'],
  steps: [
   ['Download your data first', `<p>Click your email at the top right (${B('Account security')}), press ${B('Download my data')}. You get one JSON file.</p>`],
   ['To delete an organization', `<p>${B('Organization')} → ${B('Settings')} → ${B('Danger zone')} → ${B('Delete…')}. Type the organization's name exactly, and your 2FA code if asked.</p>` + check('"Organization scheduled for deletion". Its sites stop at once.')],
   ['If it says "can\'t be deleted yet"', '<p>Money is still moving: a bill not charged yet, a payout not sent yet, an open dispute. The box says what and how to fix it. Most clear by themselves within the hour, payouts on Monday.</p>'],
   ['To delete your account', `<p>${B('Account security')} → ${B('Danger zone')} → ${B('Delete account…')}. Type your email address. If you are the only owner of an organization with other people, first make someone else owner (or delete it).</p>`],
   ['Changed your mind?', `<p>Account: just log in again within 30 days. Organization: ${B('Account security')} → ${B('Organizations scheduled for deletion')} → ${B('Restore')}.</p>`],
  ],
  problems: [['"This account is protected by the platform"', 'That account belongs to the platform operator and can\'t be deleted.']],
  intro: '<p>After 30 days everything is erased, except money records the law makes us keep, under an anonymous id. Details: <a href="/privacy/">privacy</a> and <a href="/docs/delete/">Delete your account or organization</a>.</p>',
  next: [['two-factor', 'Turn on two-factor authentication']] },

{ slug: 'ad-free-option', aud: 'owners', title: 'Give my readers an ad-free option by lending compute',
  get: 'Readers choose: see ads, or lend a little GPU and read without ads. Your site is told which, and remembers it.',
  fig: shot('myblog.com', card('PageWatt', mut('Support myblog.com without ads? Lend a little of your graphics chip while you read. It stops when you leave.') + row(btn('No, show ads'), btn('Lend compute, hide ads', true)))),
  time: '15 minutes', need: ['A verified site with the runner', 'Access to your ad code (to switch it off for lenders)'],
  steps: [
   ['Open the Banner card', `<p>On ${dash}, open your site and scroll to ${B('Banner')}.</p>`],
   ['Make it look like your site', `<p>Under ${B('Colors')}, pick ${B('Background')}, ${B('Text')}, ${B('Button and meter')}. Under ${B('Shape and type')}, set ${B('Font')}, ${B('Corner radius')} and ${B('Position')}.</p>` + check('the preview change as you go. It is drawn by the real runner; nothing runs.')],
   ['Turn on the ad-free offer', `<p>Under ${B('Wording')}, tick ${B('Offer: lend compute instead of seeing ads')}. Set ${B('Yes button')} to ${B('Lend compute, hide ads')} and ${B('No button')} to ${B('No, show ads')}.</p>`],
   ['Copy your snippet', `<p>Under ${B('Your snippet')}, press ${B('Copy')}. Paste it in place of the plain runner line, before <code>&lt;/head&gt;</code>.</p>`],
   ['Stop the ad flash', `<p>Under ${B('Hide ads for lenders')}, copy the tiny script and put it in <code>&lt;head&gt;</code> <em>before</em> your ad code. It reads a cookie the runner sets on a yes (<code>pagewatt_lend=1</code>, only the choice, no identifier).</p>`],
   ['Hide the ads', '<p>The simplest way, pure CSS (change <code>.ad-slot</code> to your ad class):</p>' + code('css', '.pagewatt-lending .ad-slot { display: none; }') + '<p>Better: do not load the ad script at all for lenders. Examples for AdSense, Ad Manager, PHP, Node and WordPress: <a href="/docs/ads-off/">Lend compute instead of ads</a>.</p>'],
   ['Test both choices', '<p>Open your site in a private window: press yes, reload: no ads. Press Stop on the meter: ads come back.</p>'],
  ],
  problems: [['Ads flash before hiding', 'The head script must come before your ad code.'], ['Cached pages show ads to lenders', 'Use the CSS class (works on cached pages), or vary your cache on the pagewatt_lend cookie.'], ['No banner on my phone', 'On purpose: phones and browsers that cannot do the work never see it, and keep ads.']],
  next: [['search-box', 'Give the lent compute something to do']] },

{ slug: 'verify-receipt', aud: 'buyers', title: 'Verify a receipt',
  get: 'Proof, checked on your own computer, that the hours you paid or earned are what PageWatt signed.',
  fig: flow('Download receipts', 'Fetch PageWatt\'s public key', 'node verify-receipt.mjs', '"valid" per hour'),
  time: '5 minutes', need: ['Node 22 or later', 'Some receipts (sellers: your site, Earnings; buyers: an order)'],
  steps: [
   ['Get your receipts', `<p>Seller: your site page, ${B('Earnings')}, press ${B('Download as JSON')}. Buyer: open the order and download its receipts.</p>`],
   ['Save the checker', '<p>Copy the script from the <a href="/docs/tutorials/verify-receipt/">receipt tutorial</a> into a file named <code>verify-receipt.mjs</code>, in the same folder.</p>'],
   ['Run it', code('sh', 'node verify-receipt.mjs pagewatt-receipts-your-site.json') + check('one line per hour, each ending with "valid" and an amount.')],
  ],
  problems: [['INVALID', 'The file was edited, or it is not from PageWatt. Download it again. If it stays invalid, do not trust it.'], ['"not signed yet"', 'The current hour is signed when it closes.']],
  next: [['buy-compute', 'Buy compute']] },

{ slug: 'mediawiki', aud: 'owners', title: 'Install on MediaWiki',
  get: 'Your wiki gets a consent banner, a "Lend compute" footer link and a search by meaning.',
  fig: shot('your.wiki/Special:PageWattSearch', card('Search by meaning', row(inp('how do I reset my router?'), btn('Search', true)))),
  time: '15 minutes', need: ['Shell or FTP access to your MediaWiki server', 'A public wiki'],
  steps: [
   ['Copy the extension', '<p>Copy the folder <code>integrations/mediawiki</code> from the PageWatt repository into your wiki as <code>extensions/PageWatt</code>.</p>'],
   ['Add the wiki in the dashboard', `<p>${dash}, ${B('Add site')} with your wiki domain, verify it (see the <a href="../search-box/">search box walkthrough</a>, step 4). Note the site id.</p>`],
   ['Turn it on', '<p>Add to the end of <code>LocalSettings.php</code>:</p>' + code('php', "wfLoadExtension( 'PageWatt' );\n$wgPageWattSiteId = 'your-site-id';") + check('the banner on article pages (when there is work) and "Lend compute" in the footer.')],
   ['Build the index', `<p>On your site page, replace the sitemap address with the line below, then press ${B('Build a search index from this sitemap')}.</p>` + code('text', 'https://your.wiki/index.php?title=Special:PageWattSitemap')],
   ['Link the search', '<p>Edit the page <code>MediaWiki:Sidebar</code> and add:</p>' + code('text', '** Special:PageWattSearch|Search by meaning')],
  ],
  problems: [['Sitemap refused', 'The address must be on the verified domain.']],
  next: [['keep-index-fresh', 'Keep the index fresh']] },

{ slug: 'overnight', aud: 'companies', title: 'Run overnight mode',
  get: 'Your organization\'s charging phones and laptops work on its private jobs while you sleep.',
  fig: shot('overnight.pagewatt.com', card('Lend your device while it charges', row(mut('☐ This computer is plugged in.'), btn('Start overnight mode', true)))),
  time: '2 minutes', need: ['A device on its charger', 'An organization with a PageWatt private fleet', 'Chrome, Edge or another browser with WebGPU (or it falls back to the slower CPU path)'],
  steps: [
   ['Open the page', '<p>Go to <a href="https://overnight.pagewatt.com/">overnight.pagewatt.com</a>.</p>'],
   ['Sign in with your organization', '<p>Press ' + B('Sign in with your organization') + '. An admin approves the device in the dashboard, under ' + B('Private fleet') + '. Overnight mode works only for your organization.</p>'],
   ['Plug in', '<p>Connect the charger. On a computer the browser cannot always tell; tick ' + B('This computer is plugged in') + '.</p>'],
   ['Press Start overnight mode', check('a meter with work done. Press Pause any time.')],
   ['Leave the page open', '<p>Screen can dim. It stops when you unplug, close the tab or switch to another tab.</p>'],
   ['See the work', '<p>Your organization\'s jobs and devices show in the dashboard, under ' + B('Private fleet') + '.</p>'],
  ],
  problems: [['It stops by itself', 'The tab was hidden or the device unplugged. That is on purpose.']],
  next: [['https://pagewatt.com/for/enterprises/', 'More for organizations']] },

{ slug: 'remove-my-data', aud: 'readers', title: 'Remove everything PageWatt stored on my computer',
  get: 'Your choice, your random key and the downloaded AI models are gone, and your space comes back.',
  fig: shot('example.org', card('PageWatt · Paused', row(mut('Remove PageWatt data from this site'), btn('OK', true)))),
  time: '1 minute per website', need: ['The websites where you said yes to lending compute'],
  steps: [
   ['Open a website where you lent compute', '<p>Your browser keeps PageWatt\'s data in a separate box for each website, so you clean each one there.</p>'],
   ['Open the meter', '<p>Click the text of the PageWatt meter at the bottom of the page (or look at the small print of the banner).</p>'],
   ['Press Remove PageWatt data from this site', check('a message that says how many MB came back. PageWatt is stopped.')],
   ['Clean PageWatt\'s own sites', '<p>Open <a href="https://impact.pagewatt.com/wipe">impact.pagewatt.com/wipe</a> and <a href="https://overnight.pagewatt.com/wipe">overnight.pagewatt.com/wipe</a> and press ' + B('Remove all my data') + '.</p>'],
  ],
  problems: [['I can\'t find the meter', 'You never said yes there, or you pressed Stop. Remove the site\'s data by hand: see the docs page below.']],
  next: [['https://pagewatt.com/docs/wipe/', 'What PageWatt stores, and removing it by hand']] },

{ slug: 'encrypted-scoring', aud: 'developers', feature: 'encrypted', title: 'Encrypted scoring (Node example)',
  get: 'Score your private rows with a simple model, where the computer doing the math never sees the data.',
  fig: flow('Your rows (secret)', 'encryptRows', 'Browser computes on ciphertext', 'decryptScores', 'One score per row'),
  time: '20 minutes', need: ['Node 23.6 or later (runs TypeScript files directly)', 'The PageWatt repository (the <code>@pagewatt/fhe</code> package is not on npm yet)', 'A linear model: weights and a bias'],
  intro: '<p class="note">The library and the steps below run on your own machine.</p>',
  steps: [
   ['Get the code', code('sh', 'git clone https://github.com/PageWatt/pagewatt && cd pagewatt\npnpm install')],
   ['Write the script', '<p>Create <code>score.ts</code> at the repo root. It makes keys, encrypts 3 rows, scores them as a contributor would, and decrypts.</p>' + code('ts', `import { loadSeal, blockFor, generateKeys, encryptRows, prepareEvaluation, evaluateLinear, decryptScores, sigmoid } from './packages/fhe/src/index.ts';

const seal = await loadSeal();
const model = { weights: [0.8, -1.2, 0.3], bias: 0.1 };
const setup = { params: 'n8192' as const, block: blockFor(model.weights.length) };

const keys = generateKeys(seal, setup);           // the secret key stays with you
const rows = [[1, 0, 2], [0, 1, 1], [2, 2, 0]];
const cipher = encryptRows(seal, keys, rows);     // what contributors receive

// What a contributor's browser does: math on ciphertexts it cannot read.
const ev = prepareEvaluation(seal, setup, keys.evalKey, model);
const results = cipher.map(c => evaluateLinear(seal, ev, c));

const scores = decryptScores(seal, keys, results, rows.length);
console.log(scores.map(s => sigmoid(s).toFixed(3)));`)],
   ['Run it', code('sh', 'node --experimental-wasm-exnref score.ts') + '<p>The flag turns on a WebAssembly feature the encryption library needs.</p>' + check('[ \'0.818\', \'0.310\', \'0.332\' ]: one score per row. Compare with the plain formula: they match to about 4 decimals.')],
  ],
  problems: [['Field name errors', 'Check <code>packages/fhe/src/ckks.ts</code> for the exact <code>FheSetup</code> and <code>CustomerKeys</code> fields.'], ['Too slow', 'Use the smaller n4096 parameters: faster, less precise.']],
  next: [['https://pagewatt.com/docs/encrypted-jobs/', 'What encrypted jobs can and cannot do']] },
];

const AUD = [['owners', 'Website owners', '/for/site-owners/'], ['companies', 'Organizations', '/for/enterprises/'], ['buyers', 'Buyers', '/for/buyers/'], ['readers', 'Readers and contributors', '/for/readers/'], ['developers', 'Developers', null]];
const audName = k => AUD.find(a => a[0] === k)[1];

const page = (title, desc, crumbs, body, pager = '', feature) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(title)} · PageWatt docs</title>
<meta name="description" content="${esc(desc)}">
${feature ? `<meta name="pagewatt-feature" content="${feature}">\n` : ''}<!--@head-->
${STYLE}
</head>
<body>
<!--@header-->
<div class="docs">
<!--@docs-nav-->
<main id="main" class="docs-main" data-doc>
${body}
${pager}
</main>
<aside class="toc" data-toc aria-label="On this page"></aside>
</div>
<!--@footer-->
</body>
</html>
`;
const href = n => n.startsWith('http') ? n.replace('https://pagewatt.com', '') : `/docs/step-by-step/${n}/`;
const title = n => n.startsWith('http') ? null : W.find(w => w.slug === n)?.title;
// Docs pages that belong to a feature flag (their own <meta name="pagewatt-feature">).
const DOC_FEATURE = { '/docs/images/': 'images', '/docs/prompts/': 'prompts', '/docs/perpetual-jobs/': 'perpetualJobs', '/docs/encrypted-jobs/': 'encrypted', '/docs/models/': 'anyModel', '/docs/tutorials/alt-text/': 'images', '/docs/tutorials/meta-descriptions/': 'prompts' };
const featureOf = n => n.startsWith('http') ? DOC_FEATURE[href(n)] : W.find(w => w.slug === n)?.feature;
/** Keeps `yes` only when the flag is on (resolved at build time by vite.config.ts). */
const iff = (flag, yes, no = '') => flag ? `<!--@if ${flag}-->${yes}${no ? `<!--@else-->${no}` : ''}<!--@endif-->` : yes;
/** The first of `list` whose flag is on, falling back down the list, then to `last`. */
const firstShown = (list, link, last = '') => list.length ? iff(list[0].feature, link(list[0]), firstShown(list.slice(1), link, last)) : last;

W.forEach((w, i) => {
  const body = `<header>
<nav class="crumbs" aria-label="Breadcrumb"><a href="/docs/">Docs</a><span aria-hidden="true">/</span><a href="/docs/step-by-step/">Step by step</a></nav>
<h1>${esc(w.title)}</h1>
<p class="lead">${esc(w.get)}</p>
</header>
<article class="prose">
<p class="muted small">For ${audName(w.aud).toLowerCase()}.</p>
${w.fig}
<div class="sbs-meta"><div><b>Time</b>${w.time}</div><div><b>You need</b><ul>${w.need.map(n => `<li>${n}</li>`).join('')}</ul></div></div>
${w.intro ?? ''}
<h2>Steps</h2>
<ol class="steps">
${w.steps.map(([t, h]) => `<li><h3>${esc(t)}</h3>${h.startsWith('<') ? h : `<p>${h}</p>`}</li>`).join('\n')}
</ol>
<h2>If something goes wrong</h2>
<dl>${w.problems.map(([p, f]) => `<dt><strong>${p}</strong></dt><dd>${f}</dd>`).join('')}</dl>
<h2>Next</h2>
<ul>${w.next.map(([n, l]) => iff(featureOf(n), `<li><a href="${href(n)}">${esc(l)}</a></li>`)).join('')}</ul>
</article>`;
  const prevLink = p => `<a class="prev" href="${href(p.slug)}"><small>Previous</small>${esc(p.title)}</a>`;
  const nextLink = n => `<a class="next" href="${href(n.slug)}"><small>Next</small>${esc(n.title)}</a>`;
  const pager = `<nav class="pager" aria-label="Previous and next">${firstShown(W.slice(0, i).reverse(), prevLink, '<a class="prev" href="/docs/step-by-step/"><small>Back</small>Step by step</a>')}${firstShown(W.slice(i + 1), nextLink)}</nav>`;
  mkdirSync(join(OUT, w.slug), { recursive: true });
  writeFileSync(join(OUT, w.slug, 'index.html'), page(w.title + ' (step by step)', w.get, null, body, pager, w.feature));
});

const index = `<header>
<nav class="crumbs" aria-label="Breadcrumb"><a href="/docs/">Docs</a></nav>
<h1>Step by step</h1>
<p class="lead">Real goals, tiny steps. Each walkthrough says how long it takes, what you need, which button to press, and what you should see after. No experience needed.</p>
</header>
<article class="prose">
${AUD.map(([k, name, forUrl]) => {
  const ws = W.filter(w => w.aud === k);
  if (!ws.length) return '';
  // A group whose walkthroughs all share one flag disappears with it.
  const groupFlag = ws.every(w => w.feature && w.feature === ws[0].feature) ? ws[0].feature : undefined;
  return iff(groupFlag, `<h2 id="${k}">${name}</h2>${forUrl ? `<p class="muted small">Why it matters for you: <a href="${forUrl}">PageWatt for ${name.toLowerCase()}</a>.</p>` : ''}
<div class="sbs-cards">${ws.map(w => iff(w.feature, `<a class="card card--link" href="${href(w.slug)}"><span class="card__kicker">${esc(w.time.split(',')[0])}</span><h3>${esc(w.title)}</h3><p>${esc(w.get)}</p><span class="link-arrow">Start <span class="arrow" aria-hidden="true">&rarr;</span></span></a>`)).join('')}</div>`);
}).join('\n')}
<p class="small muted">Already comfortable with APIs? The <a href="/docs/tutorials/search-box/">tutorials</a> and <a href="/docs/api/">API reference</a> are shorter.</p>
</article>`;
writeFileSync(join(OUT, 'index.html'), page('Step by step', 'Step-by-step walkthroughs of every PageWatt feature: real goals, one action per step, what you should see.', null, index));
console.log('wrote', W.length + 1, 'pages');
