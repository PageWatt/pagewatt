// Entry point of runner.js. A site adds:
//   <script src="https://cdn.pagewatt.com/runner.js" data-site="your-site-id" defer></script>
// Optional: data-api (platform URL), data-name (site name for the banner), data-cap (percent),
// data-impact (contributor impact page).

import { Runner } from './index.ts';

const script = document.currentScript as HTMLScriptElement | null;
const d = script?.dataset ?? {};
const site = d.site;

if (!site) console.warn('PageWatt: add data-site="<your site id>" to the runner script tag.');
else {
  const runner = new Runner({
    site,
    api: (d.api ?? 'https://api.pagewatt.com').replace(/\/$/, ''),
    siteName: d.name,
    cap: d.cap ? Number(d.cap) : undefined,
    impact: (d.impact ?? 'https://impact.pagewatt.com').replace(/\/$/, '')
  });
  // Page controls, e.g. a "Lend compute" link in the footer: PageWatt.start() / PageWatt.stop().
  (window as any).PageWatt = { start: () => void runner.start(), stop: () => runner.stop() };
  const go = () => void runner.init();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
}
