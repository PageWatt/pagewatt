// Entry point of runner.js. A site adds:
//   <script src="https://cdn.pagewatt.com/runner.js" data-site="your-site-id" defer></script>
// Optional: data-api (platform URL), data-name (site name for the banner), data-cap (percent),
// data-impact (contributor impact page), and the banner look: data-bg, -text, -accent, -on-accent,
// -link, -font, -radius, -position, -size, -theme, -logo, -lang, -intro, -yes, -no, -ads (style.ts).
// Ads-off integration (lend.ts): PageWatt.state(), pagewatt:* events, html.pagewatt-lending, cookie pagewatt_lend.
// Devices (SPEC §11, packages/spec devices.ts): data-cap is for a computer plugged in; data-cap-battery,
// data-cap-mobile, data-battery (on/off), data-mobile (on/charging/off), data-min-battery, data-min-battery-mobile,
// data-mobile-data (on/off) and data-mobile-data-mb set the rest. Readings a browser can't give count as allowed.
// data-extension: ids of the PageWatt browser extension to look for (for testing an unpublished build).
// data-model-mirror and data-runtime-mirror: internal mirrors for self-hosted, air-gapped setups (every
// file is still checked against its pinned sha256).

import { parsePolicy } from '@pagewatt/spec';
import { Runner } from './index.ts';
import { CLASS, hasCookie } from './lend.ts';
import { parseConfig } from './style.ts';
import { UI } from './ui.ts';
import { setWorkerUrl } from './worker-source.ts';

const script = document.currentScript as HTMLScriptElement | null;
const d = script?.dataset ?? {};
const site = d.site;
// Hide ads at once on a returning lender's page, before the runner has checked anything.
if (hasCookie(document.cookie)) document.documentElement.classList.add(CLASS);

if (script?.src) UI.base = new URL('.', script.src).href; // translations: i18n/<lang>.json next to runner.js
if (script?.src) setWorkerUrl(script.src); // the sandbox: worker-<hash>.js next to runner.js, checked by hash
if (!site) console.warn('PageWatt: add data-site="<your site id>" to the runner script tag.');
else {
  const runner = new Runner({
    site,
    api: (d.api ?? 'https://api.pagewatt.com').replace(/\/$/, ''),
    siteName: d.name,
    cap: d.cap ? Number(d.cap) : undefined,
    devices: parsePolicy(d),
    impact: (d.impact ?? 'https://impact.pagewatt.com').replace(/\/$/, ''),
    banner: parseConfig(d),
    extensions: d.extension?.split(','),
    mirror: d.modelMirror || d.runtimeMirror ? { models: d.modelMirror, runtime: d.runtimeMirror } : undefined,
    // "Manage downloads": manage.js sits next to runner.js and loads only when the visitor opens it.
    manage: () => import(/* @vite-ignore */ new URL('manage.js', script?.src || 'https://cdn.pagewatt.com/').href)
  });
  // Page controls, e.g. a "Lend compute" link in the footer: PageWatt.start() / PageWatt.stop().
  // PageWatt.state(): { lending, since, mode }, for sites that hide ads while the visitor lends.
  // PageWatt.wipe(): stops and removes all PageWatt data for this site; resolves to { removed, freedBytes }.
  // PageWatt.ask() shows the banner again, even after "No thanks" or Stop; links with class pagewatt-lend do the same.
  (window as any).PageWatt = { start: () => void runner.start(), ask: () => void runner.ask(), stop: () => runner.stop(), state: () => runner.lendState(), wipe: () => runner.wipe() };
  document.addEventListener('click', e => {
    const a = (e.target as Element | null)?.closest?.('.pagewatt-lend');
    if (!a) return;
    e.preventDefault();
    e.stopImmediatePropagation(); // older plugin snippets also call PageWatt.start() on these links: the banner asks first
    void runner.ask();
  }, true);
  const go = () => void runner.init();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
}
