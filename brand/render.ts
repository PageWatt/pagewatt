// Renders the PNG icons from the SVGs (no ImageMagick needed): node render.ts
// Writes brand/web/: everything a site serves (favicons, app icons, link-preview image, logos).
// The dashboard and impact apps serve that folder; the demo and tales builds copy it.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';

const dir = import.meta.dirname, web = join(dir, 'web');
mkdirSync(web, { recursive: true });
for (const f of ['logo.svg', 'logo-white.svg', 'favicon.svg']) copyFileSync(join(dir, f), join(web, f));
const logo = readFileSync(join(dir, 'logo.svg'), 'utf8');
const path = /<path[^>]*\/>/.exec(logo)![0];
const W = 120, H = 128; // the logo's viewBox

/** The logo centered on a square canvas, `scale` of its side, on an optional background. */
function square(size: number, scale: number, background?: string): string {
  const s = (size * scale) / H, x = (size - W * s) / 2, y = (size - H * s) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">${background ? `<rect width="${size}" height="${size}" fill="${background}"/>` : ''}<g transform="translate(${x} ${y}) scale(${s})">${path}</g></svg>`;
}
function png(svg: string, file: string, width?: number) {
  const out = new Resvg(svg, { fitTo: width ? { mode: 'width', value: width } : { mode: 'original' }, font: { loadSystemFonts: true } }).render().asPng();
  writeFileSync(join(web, file), out);
  console.log(file, out.length, 'bytes');
}

png(square(32, 1), 'favicon-32.png');
png(readFileSync(join(dir, 'favicon-16.svg'), 'utf8').replace('<svg ', '<svg width="16" height="16" '), 'favicon-16.png');
png(square(180, 0.7, '#fff'), 'apple-touch-icon.png');
png(`<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><g transform="translate(19 16) scale(0.75)"><rect x="-3" y="-3" width="126" height="134" rx="13" fill="#fff"/>${path}</g></svg>`, 'icon-128.png'); // browser extension stores: transparent margin, white outline for dark pages
png(square(192, 0.6, '#fff'), 'icon-192.png'); // inside the 80% safe zone of maskable icons
png(square(512, 0.6, '#fff'), 'icon-512.png');

// Link-preview image (Open Graph), 1200 × 630.
const s = 300 / H;
png(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
  <rect width="1200" height="630" fill="#fff"/>
  <g transform="translate(110 160) scale(${s})">${path}</g>
  <g font-family="Segoe UI, Helvetica, Arial, sans-serif" fill="#1d2430">
    <text x="440" y="285" font-size="104" font-weight="700">PageWatt</text>
    <text x="444" y="360" font-size="42" fill="#3a4352">AI jobs in web browsers, with consent</text>
    <text x="444" y="425" font-size="30" fill="#5a6474">Readers can lend part of their GPU</text>
    <text x="444" y="465" font-size="30" fill="#5a6474">instead of seeing ads.</text>
  </g>
</svg>`, 'og-image.png');

// The web app manifest, for "install" and Android home screens.
writeFileSync(join(web, 'site.webmanifest'), JSON.stringify({
  name: 'PageWatt', short_name: 'PageWatt', theme_color: '#ffffff', background_color: '#ffffff', display: 'standalone',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }]
}, null, 2) + '\n');
