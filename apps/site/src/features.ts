// What pagewatt.com presents. One flag per feature: true = verified working live, shown on the site;
// false = not presented at all (its pages, nav links, cards and paragraphs are left out of the build).
//
// To publish a feature once it is verified live: set its flag to true, then run
//   node scripts/step-by-step.mjs .   (only if you changed the walkthroughs)
//   npx vite build
//
// How pages use the flags (see vite.config.ts):
//   whole page:  <meta name="pagewatt-feature" content="prompts">   (several: "prompts,anyModel", all must be on)
//   a passage:   <!--@if prompts-->…<!--@else-->…<!--@endif-->       ("!prompts" for the opposite; @else optional)
// The build stops with an error on an unknown flag name or on a link to a page that is left out.

export const FEATURES = {
  // ---- Verified live ----
  /** Search index from a sitemap, the <pagewatt-search> widget, the demo site. */
  search: true,
  /** Transcription: draft presets (English Moonshine tiny, French Whisper small), podcast feeds and MP3 lists,
   *  SRT/VTT formats, confidence marks. */
  transcription: true,
  /** Consent banner, meter, banner customizer, the ads-off signal. */
  banner: true,
  /** Dashboard: sites, domain verification, jobs, API keys, webhooks. */
  dashboard: true,
  /** Organizations, roles, audit log, sessions, two-factor authentication, account/organization deletion, data export. */
  organizations: true,
  /** Wipe everything PageWatt stored locally (meter link, /wipe pages). */
  wipe: true,
  /** Exchange: credits, idle choice bank/donate/off, open-data causes. */
  exchange: true,
  /** Overnight mode for causes (overnight.pagewatt.com). */
  overnight: true,
  /** MediaWiki extension. */
  mediawiki: true,
  /** Market: buyers, signed orders, auction, receipts, Stripe payouts, selling capacity. */
  market: true,
  /** Self-hosting the coordinator. */
  selfHosting: true,

  // ---- Not yet verified live: not presented ----
  /** Prompt jobs over pages (LLM): tags, summaries, your own task in plain words. */
  prompts: false,
  /** Image presets: alt text, OCR, image search. */
  images: false,
  /** Any Hugging Face model picker (GGUF / WebLLM). */
  anyModel: false,
  /** Private fleet (an organization's own devices) and device pairing. */
  privateFleet: false,
  /** Fragmented privacy level (pseudonymized fragments). */
  fragmented: false,
  /** Encrypted privacy level (homomorphic encryption). */
  encrypted: false,
  /** Capacity providers (selling a fleet's capacity as a provider). */
  providers: false,
  /** Crowd-verified transcription (several browsers vote on each piece). */
  crowdTranscription: false,
  /** Larger transcription models on capable devices (Whisper turbo and the tier ladder above the draft presets). */
  largeTranscription: false,
  /** Perpetual jobs (re-read the sitemap on a schedule, process new pages only). Not in the verified list yet. */
  perpetualJobs: false
} as const satisfies Record<string, boolean>;

export type Feature = keyof typeof FEATURES;
