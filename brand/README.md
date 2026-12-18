# PageWatt brand

- `logo.webp`: the original drawing. `logo.svg`: hand-drawn from it (one path, 120 × 128, holes for the
  dots and the inside of the bolt, so it works on any background). `logo-white.svg`: for dark backgrounds.
- `favicon.svg`: the logo, black, white in dark mode. `favicon-16.svg`: simplified (solid bolt, no dots).
- `head.html`: the `<head>` lines for favicons, app icons and the manifest.
- `node render.ts` writes `web/`: favicons (16, 32), apple-touch-icon (180, white tile), icon-192/512,
  og-image (1200 × 630 link preview), the SVGs and `site.webmanifest`. The dashboard and impact apps
  serve `web/` as their public folder; the demo and tales builds copy it.
