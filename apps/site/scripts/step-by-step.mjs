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
.sbs-check::before{content:"Expected result: ";font-weight:600}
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
{ slug: 'search-box', aud: 'owners', title: 'Add a search box to a site',
  get: 'This guide adds a search box that finds passages by their meaning, using an index built by the browsers of the site\'s readers.',
  fig: shot(D + '/sites/your-site', card('3. Search box', mut('Put this where the search box should appear:') + row(inp('<pagewatt-search site="…" job="latest">'), btn('Copy', true)))),
  time: '10 minutes, then a few hours of reader visits', need: ['A blog or website that can be edited', 'A sitemap (usually at /sitemap.xml)', 'An email address'],
  steps: [
   ['Open the dashboard', `<p>Go to ${dash}. Type your email and press ${B('Email me a login link')} (or ${B('Continue with GitHub')} / ${B('Continue with Google')}).</p>`],
   ['Open the link in your email', '<p>The link logs you in without a password.</p>' + check('the page "Add a site" is displayed.')],
   ['Type your domain', `<p>In ${B('Add a site')}, type your domain, like <code>myblog.com</code> (no https://). Press ${B('Add site')}.</p>`],
   ['Verify the domain', `<p>The dashboard shows ${B('Verify that you own …')}. There are two methods. Either add the <code>TXT</code> record shown to the DNS settings of the domain, <em>or</em> upload the file shown to the website. Then press ${B('Check now')}.</p>` + check('a card named "1. Install" appears. DNS changes can take several minutes. If the card does not appear, press Check now again later.')],
   ['Add the script to every page', `<p>In ${B('1. Install')}, press ${B('Copy')}. Paste the line into the template of the site, just before <code>&lt;/head&gt;</code>. It has the following form:</p>` + code('html', '<script src="https://cdn.pagewatt.com/runner.js" data-site="your-site-id" defer></script>') + '<p>On WordPress, this can be done with a plugin for header scripts. On Ghost, the setting is under Settings, Code injection, Site header.</p>'],
   ['Start the index', `<p>In ${B('2. Workload')}, check that the address is that of the sitemap. Press ${B('Build a search index from this sitemap')}.</p>` + check('a job named search-index appears. Its status is "preparing" while PageWatt reads the pages, and then "active".')],
   ['Wait for the index', '<p>The work is done by readers who agree in the banner, a few passages at a time. The progress is shown under <em>tasks done</em>. If there are few readers, press ' + B('Get outside help') + ' on the job to use credits.</p>'],
   ['Add the search box', `<p>In ${B('3. Search box')}, press ${B('Copy')}. Paste the code on the search page or in a sidebar widget.</p>` + code('html', '<script src="https://cdn.pagewatt.com/search.js" defer></script>\n<pagewatt-search site="your-site-id" job="latest"></pagewatt-search>') + '<p>With <code>job="latest"</code>, the search box always uses the most recent index, and the code does not have to be changed later.</p>' + check('a search box is displayed. Until the index is finished, it uses keyword matching.')],
  ],
  problems: [['"Check now" says not verified', 'DNS changes can take up to an hour. The file method takes effect immediately.'], ['The banner does not appear', 'The banner is displayed only when work is available. Start the index first, then open the site in a new tab.'], ['The search finds nothing', 'The index may still be "preparing" or may not have any verified tasks yet. Keyword matching is available in the meantime.']],
  next: [['keep-index-fresh', 'Keep a search index up to date'], ['ad-free-option', 'Offer an ad-free option']] },

{ slug: 'podcast-transcripts', aud: 'owners', title: 'Transcribe a podcast',
  get: 'This guide creates transcripts of the episodes of a podcast, in the language of the podcast, using the browsers of the site\'s visitors.',
  fig: shot(D + '/sites/your-site', card('Transcribe audio', row(mut('◉ My podcast feed (RSS)'), mut('○ A list of MP3 files')) + inp('https://mypodcast.com/feed.xml') + row(mut('Language: English (Moonshine tiny, 80 MB)'), btn('Transcribe', true)))),
  time: '5 minutes, then reader visits', need: ['A verified site (steps 1 to 5 of <a href="../search-box/">Add a search box to a site</a>)', 'A podcast feed or MP3 files on the verified domain'],
  steps: [
   ['Open your site', `<p>On ${dash}, in your sites list, press ${B('Open')}.</p>`],
   ['Open the transcription form', `<p>In ${B('2. Workload')}, press ${B('Transcribe audio')}.</p>`],
   ['Enter the source of the episodes', `<p>Leave ${B('My podcast feed (RSS)')} selected and enter the address of the feed. The feed must be on the verified domain, which shows that the episodes belong to the site. The audio itself may be stored by a podcast host. ${B('Episodes')} sets how many of the most recent episodes are transcribed.</p>` + code('text', 'https://mypodcast.com/feed.xml') + `<p>If there is no feed, choose ${B('A list of MP3 files')}. Enter one MP3 file on the domain per line, followed by a space and the page on which the episode is published.</p>`],
   ['Choose the language', `<p>The ${B('Language')} menu first lists the languages whose quality has been measured, with their rating. These are English (which uses a smaller and faster model), Chinese, Hindi, Spanish, French, Arabic, Bengali, Portuguese, Russian, Urdu, Indonesian, German, Japanese, Italian, Korean, Turkish and Vietnamese (which use Whisper small). The <a href="/docs/transcription/#languages">transcription guide</a> gives the error rates.</p><p>For another language, choose ${B('Other language (code)')} and enter its Whisper code, for example <code>pl</code> for Polish or <code>nl</code> for Dutch. The quality for these languages has not been measured yet.</p>`],
   ['Press Transcribe', `<p>Press ${B('Transcribe')}. Long files are divided into pieces of 30 seconds, and each reader downloads only the piece to be transcribed.</p>` + check('a new job appears in the Workload table.')],
   ['Retrieve the text', `<p>When the work is done, press ${B('Transcript')} on the job. The text is also available at the following address, in which the two ids have to be replaced:</p>` + code('text', 'https://api.pagewatt.com/v1/sites/your-site-id/jobs/your-job-id/transcript') + check('the text of each episode is displayed in order.')],
  ],
  problems: [['"feed: an https URL on …"', 'The feed must be on the verified domain. If it is served only by a podcast host, publish a copy on the domain, which many hosts and CMS plugins support, or use the list of MP3 files.'], ['"no episode audio is on a public https address"', 'The audio must be available over https on a public host, without an IP address, a password or a non-standard port.'], ['Transcription in languages other than English is slow', 'Whisper small has a size of 300 MB and is about a third as fast as the English model. Speed up (paid) or Get outside help provides additional capacity.'], ['The transcript contains many errors', 'The quality varies between languages, as shown in the menu. Transcripts should be reviewed before publication.']],
  next: [['tag-articles', 'Assign topics to pages'], ['buy-compute', 'Buy computing capacity']] },

{ slug: 'alt-text', aud: 'owners', feature: 'images', title: 'Add alt text to images',
  get: 'This guide creates one-line descriptions for the images of a site that have none, for use by screen readers and search engines.',
  fig: shot(D + '/sites/your-site', card('Alt text, OCR and image search', row(mut('Job:'), inp('Alt text, short (one line per image)')) + row(mut('☑ Only images with no alt attribute'), btn('Describe the images', true)))),
  time: '5 minutes, then reader visits', need: ['A verified site with the runner installed', 'A sitemap', 'Images served over https'],
  steps: [
   ['Open your site', `<p>On ${dash}, press ${B('Open')}. In ${B('2. Workload')}, press ${B('Alt text, OCR and image search')}.</p>`],
   ['Choose the job', `<p>Under ${B('Job')}, choose ${B('Alt text, short (one line per image)')}. The detailed option gives longer descriptions, for example for charts and diagrams.</p>`],
   ['Keep the filter selected', `<p>${B('Only images with no alt attribute')} excludes images that already have alt text. Images with <code>alt=""</code>, which marks decorative images, are also excluded.</p>`],
   ['Press Describe the images', '<p>PageWatt reads the pages and lists their images, up to 50 per page and 5,000 per job.</p>' + check('a job appears in the Workload table. Images on a host that does not allow cross-origin requests are listed as skipped.')],
   ['Download the alt text', `<p>When the work is done, press ${B('Alt text export')} on the job. The file lists the address and the alt text of each image.</p>`],
   ['Review and apply the results', '<p>Review the descriptions before publication, since small models can be wrong about details. They can be entered in the media library of the CMS or applied with a script.</p>'],
  ],
  problems: [['Many images are skipped', 'The host of the images does not allow cross-origin requests (CORS). Enable them for GET requests on images, or serve the images from the domain of the site.'], ['The descriptions are too general', 'The detailed option is more suitable for complex images.']],
  next: [['ocr', 'Extract text from scanned pages'], ['https://pagewatt.com/docs/images/', 'Images reference']] },

{ slug: 'ocr', aud: 'owners', feature: 'images', title: 'Extract text from scanned pages (OCR)',
  get: 'This guide extracts the text of scanned pages, posters and other images of text on a site, so that it can be searched or read by screen readers.',
  fig: flow('Scanned image on a page', 'Text recognition (OCR) in a reader\'s browser', 'Text for each image'),
  time: '5 minutes, then reader visits', need: ['A verified site with the runner installed', 'A sitemap', 'Scans published as images on the pages of the site'],
  steps: [
   ['Open your site', `<p>On ${dash}, press ${B('Open')}. In ${B('2. Workload')}, press ${B('Alt text, OCR and image search')}.</p>`],
   ['Choose OCR', `<p>Under ${B('Job')}, choose ${B('OCR (text of scanned pages and images of text)')}.</p>`],
   ['Remove the filter', `<p>Clear ${B('Only images with no alt attribute')}, so that scans with a short alt text are also processed.</p>`],
   ['Press Describe the images', check('a job appears in the Workload table.')],
   ['Download the text', `<p>Press ${B('Results')} or ${B('JSONL')} on the job. The file contains one line per image, with its address and text.</p>`],
  ],
  problems: [['The text is disordered', 'OCR works best on clean, straight scans with text of a readable size. Results are poor for handwriting and very small text.'], ['The scans are PDF files', 'At present, only images on the pages of a site are read. Images of the pages (JPEG, PNG, WebP) can be published together with the PDF file.']],
  next: [['alt-text', 'Add alt text to images'], ['search-box', 'Add a search box to a site']] },

{ slug: 'tag-articles', aud: 'owners', feature: 'prompts', title: 'Assign topics to pages',
  get: 'This guide assigns each page of a site one topic from a given list, such as "recipes" or "travel", using a small AI model in readers\' browsers.',
  fig: shot(D + '/sites/your-site', card('Run a prompt over your pages', row(mut('Or start from'), inp('Classify into your labels')) + row(mut('Output: One label from a list')) + inp('recipes, travel, politics') + row(btn('Run preview'), btn('Start the prompt job', true)))),
  time: '10 minutes, then reader visits', need: ['A verified site with the runner installed', 'A sitemap', 'A short list of topics'],
  steps: [
   ['Open your site', `<p>On ${dash}, press ${B('Open')} next to your site.</p>`],
   ['Open the prompt form', `<p>In ${B('2. Workload')}, press ${B('Run a prompt')}.</p>`],
   ['Choose the template', `<p>In ${B('Or start from')}, choose ${B('Classify into your labels')}.</p>` + check('an instruction is filled in, and Output is set to "One label from a list".')],
   ['Enter the topics', `<p>In ${B('Labels (comma separated)')}, enter 3 to 10 short topics:</p>` + code('text', 'recipes, travel, politics, science, sport')],
   ['Preview on three pages', `<p>Open ${B('Preview on up to 3 pages, in this browser')}. Enter the addresses of one to three articles, one per line, and press ${B('Run preview')}. The first preview downloads the model (290 MB), which is then cached. Chrome or Edge with WebGPU is required.</p>` + check('a table shows each page and the topic assigned to it.')],
   ['Adjust the list', '<p>If some topics are wrong, use more specific labels, such as "home cooking" in place of "food", and repeat the preview. Answers that are not in the list are not stored, and the task is repeated.</p>'],
   ['Start the job', `<p>Check the address of the sitemap below the form, then press ${B('Start the prompt job')}.</p>` + check('a job named topics appears in the Workload table.')],
   ['Download the results', `<p>When the work is done, press ${B('Results')} or ${B('JSONL')} on the job. The file contains one line per page, with its address and topic.</p>`],
   ['Save the recipe (optional)', `<p>Press ${B('Save as a recipe')} and enter a name. Other members of the organization can then start the same job from ${B('Or start from')} → ${B('Your recipes')}.</p>`],
  ],
  problems: [['The preview reports that WebGPU is missing', 'Use a recent version of Chrome or Edge on a computer. Readers whose device does not support WebGPU with 16-bit arithmetic (shader-f16) do not receive this job.'], ['Some topics are wrong', 'Small models make mistakes. Samples should be checked before the topics are published.']],
  next: [['own-task', 'Create a custom prompt job'], ['keep-index-fresh', 'Process new pages automatically']] },

{ slug: 'own-task', aud: 'owners', feature: 'prompts', title: 'Create a custom prompt job',
  get: 'This guide creates a job from a written description, such as "rate how beginner-friendly each article is, 1 to 5, and say why", and applies it to every page of a site.',
  fig: shot(D + '/sites/your-site', card('Run a prompt over your pages', mut('Describe what you want') + row(inp('Summarize each article in one sentence'), btn('Propose a job', true)) + mut('Instruction · Output · Max tokens · Model'))),
  time: '10 minutes', need: ['A verified site with the runner installed', 'Public pages, since readers can see the content processed by their browser'],
  steps: [
   ['Open your site', `<p>On ${dash}, press ${B('Open')} next to your site. In ${B('2. Workload')}, press ${B('Run a prompt')}.</p>`],
   ['Describe the task', `<p>In ${B('Describe what you want')}, write a sentence that states what to do with each page and what the result should be.</p>` + code('text', 'rate how beginner-friendly each article is 1-5 and say why') + `<p>Press ${B('Propose a job')}.</p>` + check('the Instruction box is filled in and an Output type is selected. The proposal is made by simple rules in the browser, and the text is not sent to a server.')],
   ['Check the instruction', `<p>The ${B('Instruction')} is given to the model for each page. <code>{text}</code> is replaced by the text of the page, <code>{title}</code> by its title and <code>{url}</code> by its address. The instruction can be edited.</p>`],
   ['Choose the output', `<p>${B('Output')} can be ${B('Text')} (free text), ${B('One label from a list')} or ${B('JSON fields')} (several values, such as <code>{"score": 1-5, "why": "…"}</code>). Labels and JSON fields are checked against the list or schema.</p>`],
   ['Choose the model', `<p>By default, the job uses Qwen2.5 1.5B on devices that can run it (880 MB, about 7 tokens per second on an integrated laptop GPU) and Qwen2.5 0.5B on the others (290 MB, about 14 tokens per second). The larger model gives better answers, and the other option under ${B('Model')} uses it exclusively. Both models are multilingual and run on WebLLM. Each browser downloads its model once.</p>`],
   ['Preview on three pages', `<p>Open ${B('Preview on up to 3 pages, in this browser')}, enter up to three page addresses and press ${B('Run preview')}.</p>` + check('a table shows each page, its result and the time taken. Readers\' browsers use the same model and instruction.')],
   ['Start the job', `<p>To process new pages automatically, select ${B('Keep it running')} (see <a href="../keep-index-fresh/">Keep a search index up to date</a>). Then press ${B('Start the prompt job')}.</p>`],
  ],
  problems: [['The results are too long or wrong', 'Use a shorter and more precise instruction, reduce Max tokens or choose "One label from a list". Small models are suited to drafts and labels and are unreliable for factual questions.'], ['Private information in prompts', 'Prompts and results can be seen by readers and must not contain private information.']],
  next: [['tag-articles', 'Assign topics to pages'], ['https://pagewatt.com/docs/prompts/', 'Prompt jobs reference']] },

{ slug: 'keep-index-fresh', aud: 'owners', feature: 'perpetualJobs', title: 'Keep a search index up to date',
  get: 'This guide sets up a job that checks the sitemap at regular intervals and processes only new or changed pages. The search box uses the updated index automatically.',
  fig: flow('Every 24 hours', 'PageWatt reads the sitemap', 'New and changed pages are processed', 'The index is updated'),
  time: '5 minutes', need: ['A verified site', 'A sitemap, preferably with <code>&lt;lastmod&gt;</code> dates', 'An API key, for the search index'],
  intro: '<p class="note">Prompt jobs, such as summaries and tags, have a setting in the dashboard. For the search index, an API call is needed.</p>',
  steps: [
   ['Prompt jobs: select the option', `<p>Open the site, ${B('2. Workload')} and ${B('Run a prompt')}. Before pressing ${B('Start the prompt job')}, select ${B('Keep it running')} and choose an interval between 6 and 720 hours.</p>` + check('the job remains "running" after all pages have been processed, and new pages are added to it.')],
   ['Search index: create an API key', `<p>On the page of the site, open ${B('API keys')}, enter the label <code>index</code> and press ${B('Create API key')}. Copy the key, which is displayed only once.</p>`],
   ['Search index: create the job', code('sh', 'curl -X POST https://api.pagewatt.com/v1/sites/your-site-id/jobs/from-sitemap \\\n  -H "Authorization: Bearer pw_..." -H "content-type: application/json" \\\n  -d \'{"watchHours": 24}\'') + check('a search-index job remains active and processes new pages.')],
   ['Check the search box', '<p>The code provided by the dashboard contains <code>job="latest"</code>, which selects the most recent index. The pages do not have to be changed.</p>'],
   ['Set up notifications (optional)', `<p>On the page of the site, under ${B('Webhook')}, enter a URL, press ${B('Set webhook')} and then ${B('Send a test')}. The webhook is called when the work is complete.</p>`],
  ],
  problems: [['All pages are read again each time', 'The sitemap has no lastmod dates, so PageWatt has to read each page to detect changes. Most CMS plugins for sitemaps can add these dates.'], ['Error 401', 'The key is wrong or has been revoked. A key is valid only for the site on which it was created.']],
  next: [['search-box', 'Add a search box to a site'], ['https://pagewatt.com/docs/perpetual-jobs/', 'Perpetual jobs reference']] },

{ slug: 'buy-compute', aud: 'buyers', title: 'Process a public dataset',
  get: 'This guide explains how to order the embedding or transcription of public data on the market, where the work is recorded in signed receipts and paid directly to the sites.',
  fig: shot(D + '/buy', card('New order', row(mut('Job: Embed text'), inp('dickens-index')) + inp('{"ref": "https://www.gutenberg.org/ebooks/98", "input": "It was the best…"}') + row(mut('Max price · Budget $ · Deadline'), btn('Sign and send', true)))),
  time: '20 minutes', need: ['Data that is publicly accessible', 'A means of paying online or by bank transfer'],
  steps: [
   ['Open Buy compute', `<p>Log in at ${dash}. In the top menu, press ${B('Buy compute')}.</p>`],
   ['Create a buyer profile', `<p>Enter a name or organization and press ${B('Become a buyer')}.</p>`],
   ['Accept the agreement for buyers', `<p>In the menu, open ${B('Billing')}, tick the agreement and press ${B('Accept')}. The buyer agrees to pay each site directly for the accepted work, within 14 days of a statement.</p>` + check('"Accepted. Orders can now be placed." is displayed.')],
   ['Create a signing key', `<p>In ${B('Buy compute')}, under ${B('Signing keys')}, enter a label such as <code>laptop</code> and press ${B('Create a key')}. The browser downloads a key file, which must be kept safe because it can be used to place orders in the buyer's name.</p>`],
   ['Fill in the order', `<p>Under ${B('New order')}, choose the ${B('Job')} (embed or transcribe), enter a short name and paste the inputs. Each input is one line of JSON that includes the public page from which it was taken.</p>` + code('json', '{"ref": "https://www.gutenberg.org/ebooks/98", "input": "It was the best of times, it was the worst of times..."}')],
   ['Set the price and budget', `<p>${B('Max price')} is the highest price per unit that the buyer accepts. The last price is shown under ${B('Market')}. ${B('Budget $')} is the maximum total amount.</p>`],
   ['Sign and send the order', `<p>Select the key file in ${B('Your key file')}. Press ${B('Sign and send')}.</p>` + check('the order appears under "Orders". The first orders of a buyer are reviewed by a person and have the status "in review".')],
   ['Follow the execution', '<p>The page of the order shows the amount spent, the completed tasks and the hourly receipts.</p>'],
   ['Pay the sites', `<p>A statement is sent by email when the amount owed to a site reaches $5. Under ${B('Billing')}, press ${B('Pay')} next to the site, pay with its link or instructions, then press ${B('I have paid')}. The site confirms the payment.</p>`],
  ],
  problems: [['The order is refused', 'A sample page could not be read anonymously. Only public pages are accepted.'], ['No work is done', 'The maximum price may be below the reserve prices of the sellers, which are shown in the order book under Market.']],
  next: [['verify-receipt', 'Verify a receipt'], ['https://pagewatt.com/docs/tutorials/first-order/', 'Place an order with a script'], ['https://pagewatt.com/docs/orders/#from-python', 'Place orders from Python or JavaScript']] },

{ slug: 'sell-capacity', aud: 'owners', title: 'Sell spare capacity',
  get: 'This guide explains how a site can sell the capacity of its consenting readers when its own jobs are finished.',
  fig: shot(D + '/sites/your-site', card('Sell idle capacity', `<span><span class="sbs-pill">not selling</span></span>` + row(mut('Lowest price'), inp('0.04'), mut('USD per reference hour'), btn('Start selling', true)))),
  time: '5 minutes', need: ['A verified site with the runner installed', 'Owner or admin role'],
  steps: [
   ['Open your site', `<p>On ${dash}, press ${B('Open')} next to the site.</p>`],
   ['Find the card for sales', `<p>Scroll to ${B('Sell idle capacity')}, which also shows the last clearing price of the market.</p>`],
   ['Enter the payment details', `<p>Capacity can be sold once the organization has entered how buyers pay it, under ${B('Billing')} → ${B('Getting paid')}.</p>`],
   ['Set the reserve price', '<p>Enter the lowest acceptable price, in dollars per <em>reference hour</em> (the work done by a typical laptop graphics processor in one hour). Sales are made at the market price, which is never below this value.</p>'],
   ['Press Start selling', check('the badge "selling" and the price are displayed.')],
   ['Choose the use of unsold capacity', `<p>Under ${B('Capacity and credits')}, choose ${B('Bank it')} to earn credits for later jobs, or turn this use off.</p>`],
  ],
  problems: [['The earnings remain at zero', 'Either no buyer has bid at this price or few readers have agreed. The Market page shows the current bids.']],
  next: [['get-paid', 'Get paid by buyers']] },

{ slug: 'get-paid', aud: 'owners', title: 'Get paid by buyers',
  get: 'This guide explains how buyers pay a site directly for the capacity it has sold, and how the payments are confirmed.',
  fig: shot(D + '/billing', card('Getting paid', row(mut('Payment link'), inp('https://'), btn('Save', true)) + mut('Buyer · Work sold · Received · Owed to you'))),
  time: '10 minutes', need: ['A verified site or enrolled devices', 'A payment link (for example from Stripe or PayPal) or bank transfer details'],
  steps: [
   ['Create a payment link', '<p>Use any payment service available in your country. With Stripe, create a payment link where the customer chooses the amount. With PayPal, use a PayPal.me link. A bank transfer needs no link.</p>'],
   ['Open Billing', `<p>In the menu, press ${B('Billing')} and find ${B('Getting paid')}.</p>`],
   ['Enter the payment details', `<p>Paste the link in ${B('Payment link')}, or write how to pay in ${B('Instructions')}. Buyers of your capacity see both.</p>`],
   ['Set the limit per buyer', `<p>Enter the most that one buyer may owe each of your sites, $10 by default, and press ${B('Save')}. This is the most that can be lost if a buyer does not pay. When it is reached, the market stops assigning work from this buyer to the site.</p>` + check('"Saved." is displayed. Capacity can now be sold.')],
   ['Confirm the payments', `<p>An email is sent when a buyer declares a payment. Check that the money has arrived, then press ${B('Received')} next to the buyer, or ${B('Not received')}.</p>` + check('the amount appears under "Received" and the amount owed goes down.')],
  ],
  problems: [['A buyer does not pay', 'An unpaid statement becomes overdue after 14 days, and all bids of the buyer then stop. PageWatt does not collect debts or cover losses.'], ['A buyer paid without declaring it', 'The payment can be entered by the site itself, next to the buyer.'], ['An invoice is requested', 'Invoices, taxes and refunds are handled between the buyer and the site. The signed receipts show the work and the amounts.']],
  next: [['verify-receipt', 'Verify a receipt']] },

{ slug: 'team', aud: 'companies', title: 'Invite members and share a site',
  get: 'This guide explains how to invite members with different roles to an organization and how to share a single site with another organization.',
  fig: shot(D + '/org/members', card('Invite a member', inp('name@example.com') + row(mut('Role: Owner · Admin · Developer · Billing · Viewer'), btn('Send invitation', true)))),
  time: '5 minutes', need: ['Owner or admin role'],
  steps: [
   ['Open Organization', `<p>In the top menu, press ${B('Organization')} and open the ${B('Members')} tab.</p>`],
   ['Press Invite member', '<p>Enter the email address and choose a role. A <em>Viewer</em> can only read, a <em>Developer</em> manages jobs and keys, <em>Billing</em> manages payments, and an <em>Admin</em> has almost all permissions.</p>'],
   ['Press Send invitation', '<p>If the dashboard reports that no email was sent, copy the link shown and send it by other means. A link is valid for 7 days, can be used once and applies only to that address.</p>' + check('the person is listed under "Pending invitations".')],
   ['Share one site with another organization', `<p>On the page of the site, open ${B('Sharing')}. Enter the ID of the other organization (shown on its Organization page with a ${B('Copy')} button), the name of another organization of which <em>you</em> are a member, or the email address of a member of the other organization. Choose ${B('Viewer')} or ${B('Developer')} and press ${B('Share')}.</p>` + check('if an ID or name was entered, the organization appears in the list. If an email address was entered, a message states that the offer can be accepted.')],
   ['Acceptance (for email addresses)', `<p>The recipient logs in with that address, selects the organization to which the site is to be added, opens ${B('Organization')} → ${B('Shared sites')} and presses ${B('Accept')}. For privacy reasons, PageWatt does not disclose whether an email address has an account.</p>`],
  ],
  problems: [['The invitation is not visible to the recipient', 'The recipient must log in with the email address that was invited.'], ['"none of your organizations has this name"', 'Names can be used only for organizations of which you are a member. For others, use the ID or an email address.']],
  next: [['keep-index-fresh', 'Keep a search index up to date']] },

{ slug: 'two-factor', aud: 'companies', title: 'Turn on two-factor authentication',
  get: 'This guide adds a 6-digit code from an authenticator app to the login, and explains how to make it compulsory for an organization.',
  fig: shot(D + '/security', card('Two-factor authentication', mut('Scan this QR code with your authenticator app, then type the 6-digit code.') + row(inp('123 456'), btn('Turn on', true)))),
  time: '5 minutes', need: ['A phone with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy, Aegis…)'],
  steps: [
   ['Open Account security', `<p>On ${dash}, click the email address at the top right. The page ${B('Account security')} opens.</p>`],
   ['Press Set up an authenticator app', '<p>A QR code is displayed with a key below it.</p>'],
   ['Scan the QR code', '<p>Open the authenticator app on the phone, press <b>+</b> (add account) and point the camera at the code. Without a camera, the key can be typed instead.</p>' + check('the app shows an entry named "PageWatt" with 6 digits that change every 30 seconds.')],
   ['Enter the 6 digits and press Turn on', '<p>Use the code that is currently displayed. If it is refused, check that the clock of the phone is set automatically.</p>'],
   ['Save the 10 recovery codes', `<p>Press ${B('Download .txt')} or ${B('Copy')} and keep the codes in a safe place, such as a password manager. Each code can be used once to log in if the phone is lost.</p>` + check('"Two-factor authentication: On" is displayed.')],
   ['Later logins', '<p>After the email link, GitHub or Google, enter the code from the app. With "Trust this device for 30 days", the code is not requested again on that computer.</p>'],
   ['Require it for all members (owners and admins)', `<p>Open ${B('Organization')} → ${B('Settings')} → ${B('Two-factor authentication')}, select "Require two-factor authentication for all members", choose a grace period and press ${B('Save')}. Members who have not set it up see a banner during this period. Afterwards, they must set it up before they can continue. The ${B('Members')} tab shows who uses it.</p>`],
  ],
  problems: [['The phone is lost', 'Log in with a recovery code, then turn two-factor authentication off and set it up again with the new phone.'], ['The phone and the recovery codes are lost', 'An owner of the organization can reset it under Members → Reset 2FA. The only owner of an organization must contact the platform administrator.'], ['"Too many wrong codes"', 'After 5 wrong codes, further attempts are blocked for 10 minutes.']],
  next: [['team', 'Invite members and share a site'], ['delete-account', 'Delete an account or organization']] },

{ slug: 'delete-account', aud: 'companies', title: 'Delete an account or organization',
  get: 'This guide explains how to download the data stored by PageWatt and delete an account or organization, which can be restored for 30 days.',
  fig: shot(D + '/security', card('Danger zone', row(mut('Delete my account: you leave every organization.'), btn('Delete account…')))),
  time: '5 minutes', need: ['Owner role, to delete an organization', 'The authenticator app, if two-factor authentication is on'],
  steps: [
   ['Download the data', `<p>Click the email address at the top right to open ${B('Account security')} and press ${B('Download my data')}. The data is provided as a JSON file.</p>`],
   ['Delete an organization', `<p>Open ${B('Organization')} → ${B('Settings')} → ${B('Danger zone')} → ${B('Delete…')}. Enter the exact name of the organization and, if requested, a two-factor code.</p>` + check('"Organization scheduled for deletion" is displayed. Its sites stop immediately.')],
   ['Pending payments', '<p>The message "can\'t be deleted yet" means that a payment is pending, such as an amount owed to a site or a payment from a buyer that has not been answered. The dashboard shows the reason and how to resolve it.</p>'],
   ['Delete an account', `<p>Open ${B('Account security')} → ${B('Danger zone')} → ${B('Delete account…')} and enter the email address. The only owner of an organization with other members must first appoint another owner or delete the organization.</p>`],
   ['Restore an account or organization', `<p>An account is restored by logging in again within 30 days. An organization is restored under ${B('Account security')} → ${B('Organizations scheduled for deletion')} → ${B('Restore')}.</p>`],
  ],
  problems: [['"This account is protected by the platform"', 'The account belongs to the platform\'s operator and cannot be deleted.']],
  intro: '<p>After 30 days, the data is erased, except for financial records that must be kept by law, which are stored under an anonymous identifier. Further details are given under <a href="/privacy/">Privacy</a> and <a href="/docs/delete/">Account and organization deletion</a>.</p>',
  next: [['two-factor', 'Turn on two-factor authentication']] },

{ slug: 'ad-free-option', aud: 'owners', title: 'Offer an ad-free option',
  get: 'This guide explains how a site can let readers choose between seeing advertisements and lending computing power.',
  fig: shot('myblog.com', card('PageWatt', mut('Support myblog.com without ads? Lend a little of your graphics chip while you read. It stops when you leave.') + row(btn('No, show ads'), btn('Lend compute, hide ads', true)))),
  time: '15 minutes', need: ['A verified site with the runner installed', 'Access to the advertising code of the site'],
  steps: [
   ['Open the Banner card', `<p>On ${dash}, open the site and scroll to ${B('Banner')}.</p>`],
   ['Adjust the appearance', `<p>Under ${B('Colors')}, choose ${B('Background')}, ${B('Text')}, ${B('Button and meter')}. Under ${B('Shape and type')}, set ${B('Font')}, ${B('Corner radius')} and ${B('Position')}.</p>` + check('the preview shows the changes. It is drawn by the runner, without running any work.')],
   ['Enable the ad-free wording', `<p>Under ${B('Wording')}, select ${B('Offer: lend compute instead of seeing ads')}. Set ${B('Yes button')} to ${B('Lend compute, hide ads')} and ${B('No button')} to ${B('No, show ads')}.</p>`],
   ['Replace the script tag', `<p>Under ${B('Your snippet')}, press ${B('Copy')}. Paste the code in place of the existing script tag of the runner, before <code>&lt;/head&gt;</code>.</p>`],
   ['Add the script for returning readers', `<p>Under ${B('Hide ads for lenders')}, copy the short script and place it in <code>&lt;head&gt;</code> <em>before</em> the advertising code. It prevents advertisements from appearing briefly while the page loads. The script reads a cookie that the runner sets when the reader agrees (<code>pagewatt_lend=1</code>), which contains the choice without an identifier.</p>`],
   ['Hide the advertisements', '<p>Advertisements can be hidden with CSS, where <code>.ad-slot</code> is replaced by the class used on the site:</p>' + code('css', '.pagewatt-lending .ad-slot { display: none; }') + '<p>It is preferable not to load the advertising script at all for these readers. Examples for AdSense, Ad Manager, PHP, Node and WordPress are given in <a href="/docs/ads-off/">Hiding ads for readers who lend</a>.</p>'],
   ['Test both choices', '<p>Open the site in a private window, agree in the banner and reload the page. The advertisements should be hidden. After pressing Stop on the meter, they should be displayed again.</p>'],
  ],
  problems: [['Advertisements appear briefly', 'The script in the head of the page must be placed before the advertising code.'], ['Cached pages show advertisements to readers who lend', 'Use the CSS class, which works on cached pages, or vary the cache on the pagewatt_lend cookie.'], ['The banner does not appear on a phone', 'The banner is not displayed on phones or in browsers that cannot do the work. Advertisements are shown there as usual.']],
  next: [['search-box', 'Add a search box to a site']] },

{ slug: 'verify-receipt', aud: 'buyers', title: 'Verify a receipt',
  get: 'This guide explains how to check on a computer that a receipt was signed by PageWatt and has not been changed.',
  fig: flow('Download receipts', 'Fetch PageWatt\'s public key', 'node verify-receipt.mjs', 'Result for each hour'),
  time: '5 minutes', need: ['Node 22 or later', 'One or more receipts'],
  steps: [
   ['Download the receipts', `<p>Sellers open the page of the site and ${B('Earnings')}, then press ${B('Download as JSON')}. Buyers open the order and download its receipts.</p>`],
   ['Save the script', '<p>Copy the script from the <a href="/docs/tutorials/verify-receipt/">receipt tutorial</a> into a file named <code>verify-receipt.mjs</code>, in the same folder.</p>'],
   ['Run the script', code('sh', 'node verify-receipt.mjs pagewatt-receipts-your-site.json') + check('one line is displayed per hour, ending with "valid" and an amount.')],
  ],
  problems: [['"INVALID"', 'The file has been changed or was not issued by PageWatt. Download it again. If the result is the same, the receipt should not be relied upon.'], ['"not signed yet"', 'Receipts are signed after the end of the hour.']],
  next: [['buy-compute', 'Process a public dataset']] },

{ slug: 'mediawiki', aud: 'owners', title: 'Install the MediaWiki extension',
  get: 'This guide adds the consent banner, a "Lend compute" link in the footer and semantic search to a wiki.',
  fig: shot('your.wiki/Special:PageWattSearch', card('Search by meaning', row(inp('how do I reset my router?'), btn('Search', true)))),
  time: '15 minutes', need: ['Shell or FTP access to the MediaWiki server', 'A public wiki'],
  steps: [
   ['Copy the extension', '<p>Copy the folder <code>integrations/mediawiki</code> from the PageWatt repository to the directory of the wiki as <code>extensions/PageWatt</code>.</p>'],
   ['Add the wiki in the dashboard', `<p>On ${dash}, use ${B('Add site')} to add the domain of the wiki and verify it, as described in step 4 of <a href="../search-box/">Add a search box to a site</a>. The site id is needed in the next step.</p>`],
   ['Enable the extension', '<p>Add the following lines to the end of <code>LocalSettings.php</code>:</p>' + code('php', "wfLoadExtension( 'PageWatt' );\n$wgPageWattSiteId = 'your-site-id';") + check('"Lend compute" appears in the footer, and the banner is displayed on articles when work is available.')],
   ['Build the index', `<p>On the page of the site, replace the address of the sitemap with the one below, then press ${B('Build a search index from this sitemap')}.</p>` + code('text', 'https://your.wiki/index.php?title=Special:PageWattSitemap')],
   ['Add a link to the search', '<p>Edit the page <code>MediaWiki:Sidebar</code> and add:</p>' + code('text', '** Special:PageWattSearch|Search by meaning')],
  ],
  problems: [['The sitemap is refused', 'The address must be on the verified domain.']],
  next: [['keep-index-fresh', 'Keep a search index up to date']] },

{ slug: 'overnight', aud: 'companies', title: 'Use overnight mode',
  get: 'This guide sets up phones and laptops of an organization to process its private jobs while they are charging.',
  fig: shot('overnight.pagewatt.com', card('Lend your device while it charges', row(mut('☐ This computer is plugged in.'), btn('Start overnight mode', true)))),
  time: '2 minutes', need: ['A device connected to its charger', 'An organization with a PageWatt private fleet', 'Chrome, Edge or another browser with WebGPU (without it, the slower CPU is used)'],
  steps: [
   ['Open the page', '<p>Go to <a href="https://overnight.pagewatt.com/">overnight.pagewatt.com</a>.</p>'],
   ['Sign in with your organization', '<p>Press ' + B('Sign in with your organization') + '. An admin then approves the device in the dashboard, under ' + B('Private fleet') + '. The device works only for that organization.</p>'],
   ['Connect the charger', '<p>Some browsers cannot detect whether a computer is connected to its charger. In this case, select ' + B('This computer is plugged in') + '.</p>'],
   ['Press Start overnight mode', check('a meter shows the work done. The work can be paused at any time.')],
   ['Leave the page open', '<p>The screen may dim. The work stops when the device is unplugged, the tab is closed or another tab is selected.</p>'],
   ['Check the results', '<p>The jobs and devices of the organization are listed in the dashboard, under ' + B('Private fleet') + '.</p>'],
  ],
  problems: [['The work stops', 'Work stops automatically when the tab is hidden or the device is unplugged.']],
  next: [['https://pagewatt.com/for/enterprises/', 'PageWatt for organizations']] },

{ slug: 'remove-my-data', aud: 'readers', title: 'Remove stored data from a computer',
  get: 'This guide removes the stored choice, the random key and the downloaded AI models from a browser.',
  fig: shot('example.org', card('PageWatt · Paused', row(mut('Remove PageWatt data from this site'), btn('OK', true)))),
  time: '1 minute per website', need: ['The addresses of the websites on which computing power was lent'],
  steps: [
   ['Open the website', '<p>Browsers keep the data of each website separate. PageWatt\'s data therefore has to be removed on each website where computing power was lent.</p>'],
   ['Open the meter', '<p>Click the text of the PageWatt meter at the bottom of the page, or look at the small print of the banner.</p>'],
   ['Press Remove PageWatt data from this site', check('a message states how much space was freed. PageWatt has stopped.')],
   ['Remove data from PageWatt\'s own sites', '<p>Open <a href="https://impact.pagewatt.com/wipe">impact.pagewatt.com/wipe</a> and <a href="https://overnight.pagewatt.com/wipe">overnight.pagewatt.com/wipe</a> and press ' + B('Remove all my data') + '.</p>'],
  ],
  problems: [['The meter is not displayed', 'Either computing power was not lent on this website or Stop was pressed. The data can be removed in the settings of the browser, as described on the page below.']],
  next: [['https://pagewatt.com/docs/wipe/', 'Data removal']] },

{ slug: 'encrypted-scoring', aud: 'developers', feature: 'encrypted', title: 'Compute scores on encrypted data',
  get: 'This guide applies a linear model to encrypted data in Node, so that the program performing the computation cannot read the data.',
  fig: flow('Rows of data', 'encryptRows', 'Computation on ciphertexts', 'decryptScores', 'One score per row'),
  time: '20 minutes', need: ['Node 23.6 or later (runs TypeScript files directly)', 'The PageWatt repository (the <code>@pagewatt/fhe</code> package is not on npm yet)', 'A linear model: weights and a bias'],
  intro: '<p class="note">All steps of this example run on the user\'s own machine.</p>',
  steps: [
   ['Download the code', code('sh', 'git clone https://github.com/PageWatt/pagewatt && cd pagewatt\npnpm install')],
   ['Write the script', '<p>Create <code>score.ts</code> in the root folder of the repository. The script creates the keys, encrypts 3 rows, computes the scores in the same way as a contributor, and decrypts them.</p>' + code('ts', `import { loadSeal, blockFor, generateKeys, encryptRows, prepareEvaluation, evaluateLinear, decryptScores, sigmoid } from './packages/fhe/src/index.ts';

const seal = await loadSeal();
const model = { weights: [0.8, -1.2, 0.3], bias: 0.1 };
const setup = { params: 'n8192' as const, block: blockFor(model.weights.length) };

const keys = generateKeys(seal, setup);           // the secret key is not shared
const rows = [[1, 0, 2], [0, 1, 1], [2, 2, 0]];
const cipher = encryptRows(seal, keys, rows);     // what contributors receive

// Computation done by a contributor's browser, on ciphertexts it cannot read.
const ev = prepareEvaluation(seal, setup, keys.evalKey, model);
const results = cipher.map(c => evaluateLinear(seal, ev, c));

const scores = decryptScores(seal, keys, results, rows.length);
console.log(scores.map(s => sigmoid(s).toFixed(3)));`)],
   ['Run the script', code('sh', 'node --experimental-wasm-exnref score.ts') + '<p>The flag enables a WebAssembly feature required by the encryption library.</p>' + check('[ \'0.818\', \'0.310\', \'0.332\' ]is displayed, with one score per row. The values agree with the unencrypted computation to about 4 decimals.')],
  ],
  problems: [['Errors about field names', 'See <code>packages/fhe/src/ckks.ts</code> for the fields of <code>FheSetup</code> and <code>CustomerKeys</code>.'], ['The computation is slow', 'The smaller n4096 parameters are faster but less precise.']],
  next: [['https://pagewatt.com/docs/encrypted-jobs/', 'Encrypted jobs']] },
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
<div class="sbs-meta"><div><b>Time</b>${w.time}</div><div><b>Requirements</b><ul>${w.need.map(n => `<li>${n}</li>`).join('')}</ul></div></div>
${w.intro ?? ''}
<h2>Steps</h2>
<ol class="steps">
${w.steps.map(([t, h]) => `<li><h3>${esc(t)}</h3>${h.startsWith('<') ? h : `<p>${h}</p>`}</li>`).join('\n')}
</ol>
<h2>Troubleshooting</h2>
<dl>${w.problems.map(([p, f]) => `<dt><strong>${p}</strong></dt><dd>${f}</dd>`).join('')}</dl>
<h2>Related guides</h2>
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
<p class="lead">These guides describe common procedures one step at a time. Each lists the time needed, the requirements, the buttons to press and the expected results. No technical experience is assumed, except in the guide for developers.</p>
</header>
<article class="prose">
${AUD.map(([k, name, forUrl]) => {
  const ws = W.filter(w => w.aud === k);
  if (!ws.length) return '';
  // A group whose walkthroughs all share one flag disappears with it.
  const groupFlag = ws.every(w => w.feature && w.feature === ws[0].feature) ? ws[0].feature : undefined;
  return iff(groupFlag, `<h2 id="${k}">${name}</h2>${forUrl ? `<p class="muted small">See also <a href="${forUrl}">PageWatt for ${name.toLowerCase()}</a>.</p>` : ''}
<div class="sbs-cards">${ws.map(w => iff(w.feature, `<a class="card card--link" href="${href(w.slug)}"><span class="card__kicker">${esc(w.time.split(',')[0])}</span><h3>${esc(w.title)}</h3><p>${esc(w.get)}</p><span class="link-arrow">Read the guide <span class="arrow" aria-hidden="true">&rarr;</span></span></a>`)).join('')}</div>`);
}).join('\n')}
<p class="small muted">Shorter instructions for developers are given in the <a href="/docs/tutorials/search-box/">tutorials</a> and the <a href="/docs/api/">API reference</a>.</p>
</article>`;
writeFileSync(join(OUT, 'index.html'), page('Step by step', 'Step-by-step guides to the main functions of PageWatt, with requirements and expected results.', null, index));
console.log('wrote', W.length + 1, 'pages');
