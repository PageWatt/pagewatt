# PageWatt whitepaper

`pagewatt.tex` is the protocol paper ("PageWatt: Running AI Jobs on Browsers That Opt In", version 0.1,
18-Dec-26). Plain `article` class and packages from a standard TeX Live / MiKTeX install (amsmath, amssymb,
amsthm, geometry, graphicx, booktabs, tabularx, tikz, microtype, hyperref). No shell-escape.

## Build

From the repo root:

```sh
node whitepaper/build.mjs
```

It runs Tectonic if it finds it (on PATH, in the `TECTONIC` environment variable, or at
`%USERPROFILE%\tools\tectonic\tectonic.exe`), otherwise `latexmk -pdf`, then copies the PDF to
`apps/site/public/pagewatt-whitepaper.pdf`.

By hand:

```sh
cd whitepaper
tectonic pagewatt.tex        # first run downloads the packages it needs
# or
latexmk -pdf pagewatt.tex
```

## On the site

`apps/site` copies every file in `apps/site/public/` to the site root, so the PDF is served at
`https://pagewatt.com/pagewatt-whitepaper.pdf`. The links to it (the Why page, home "Further reading", docs
overview) are wrapped in `<!--@if whitepaper-->`; that flag is on only when the PDF exists at build time,
so a build without the PDF never links to a missing file. After changing the paper: rebuild it, then
rebuild and deploy the site (`pnpm --filter @pagewatt/site run deploy`).

## Rules for the text

Technical and sober: the protocol is the subject. Signed "PageWatt", no personal names or email. No
benchmark tables (measurements live in `bench/RESULTS.md`). No competitor names; past browser
crypto-mining is described generically. "center", never "centre". Only real, citable references.
