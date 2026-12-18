# @pagewatt/design

PageWatt's design tokens as CSS custom properties, shared by every web app (first user: `apps/site`,
pagewatt.com). No components and no element styles: just variables, so any app can adopt them one
property at a time.

## Use

```css
@import '@pagewatt/design/tokens.css';   /* Vite resolves the workspace package */

body { background: var(--pw-bg); color: var(--pw-text); font-family: var(--pw-font-sans); }
```

Add `"@pagewatt/design": "workspace:*"` to the app's dependencies.

## What is in it

| Group | Tokens | Notes |
|---|---|---|
| Palette | `--pw-gray-*`, `--pw-blue-50` … `--pw-blue-950` (brand accent), `--pw-green-*`, `--pw-red-*`, `--pw-amber-*`, `--pw-violet-*` (charts only) | raw values, to build semantic tokens |
| Colors | `--pw-bg`, `--pw-bg-raised`, `--pw-bg-sunken`, `--pw-surface`, `--pw-border`, `--pw-text`, `--pw-text-muted`, `--pw-accent`, `--pw-accent-text`, `--pw-link`, `--pw-ok`, `--pw-warn`, `--pw-danger`, `--pw-focus`, `--pw-code-bg`… | use these in apps |
| Type | `--pw-font-sans`, `--pw-font-display`, `--pw-font-serif`, `--pw-font-mono`, `--pw-text-xs` … `--pw-text-5xl`, leading, tracking, weights | system fonts only: no downloads, no third parties |
| Space | `--pw-space-1` … `--pw-space-32` (4 px base), `--pw-section` | |
| Layout | `--pw-content` (reading width), `--pw-wide`, `--pw-gutter`, `--pw-header-h` | |
| Radii | `--pw-radius-xs` … `--pw-radius-xl`, `--pw-radius-pill` | |
| Shadows | `--pw-shadow-xs` … `--pw-shadow-lg`, `--pw-ring` (focus) | |
| Motion | `--pw-ease-out`, `--pw-ease-in-out`, `--pw-duration-*` | all durations are 0 under `prefers-reduced-motion` |

Files: `tokens.css` (variables), `theme-switch.css` (the light / system / dark control), `theme.ts`
(the switch script), `theme-head.js` (inline in `<head>`: applies the saved theme before first paint),
`app.css` (element defaults and components for the app pages: see below), `static.ts` (the theme as
strings for sites built by a Node script rather than Vite).

## App components (`app.css`)

The dashboard, impact and overnight apps share one console-style component layer, built only on the
semantic tokens: `.topbar` (with `.brand`, `.nav`, `.menu-toggle`, `.topbar-menu`, `.topbar-end`), `.card`
(`.flush` for edge-to-edge content), tables in `.table-wrap` (full card width, scrolling sideways in the
card on phones), `button` / `.button` (`.primary`, `.danger`), form fields, `.row`, `.badge` (`.ok`,
`.warn`), `.notice`, `.error`, `.bar`, `.tiles` / `.tile`, `.login`. Import it after the tokens:

```css
@import '@pagewatt/design/tokens.css';
@import '@pagewatt/design/theme-switch.css';
@import '@pagewatt/design/app.css';
```

Under 720 px the `.topbar-menu` folds behind `.menu-toggle` (the app toggles `data-open` on `.topbar`);
touch screens get 40 px targets and 16 px fields.

## Static sites (`static.ts`)

`apps/demo` and `apps/testsite` are written by Node scripts. They import `themeHeadScript()`,
`themeCss()`, `themeSwitchScript()` and `themeSwitchHtml` from `packages/design/static.ts` and write the
CSS and script next to the pages, so they get the same theme with no bundler.

## Themes: light, dark, system (the standard for every PageWatt app)

Three choices: **light**, **dark**, and **system** (the default: follows `prefers-color-scheme`).
The choice is kept in `localStorage` under `pw-theme` (`light` or `dark`; nothing saved = system) and
applied before first paint, so there is no flash. Storage is per origin: each subdomain remembers its
own choice.

How it works: `tokens.css` defines both palettes. With no attribute, dark tokens apply under
`prefers-color-scheme: dark`; `<html data-theme="light">` or `data-theme="dark"` forces one.

### Adopt it in an app (four steps)

1. **Tokens and switch styles** in the app's CSS:
   ```css
   @import '@pagewatt/design/tokens.css';
   @import '@pagewatt/design/theme-switch.css';
   ```
2. **No flash:** inline the content of `theme-head.js` in a `<script>` at the top of `<head>`, before
   any stylesheet (a Vite app can read the file in `vite.config.ts` and put it in with
   `transformIndexHtml`, as `apps/site` does). It also adds `class="js"` to `<html>`.
3. **The switch** in the header:
   ```html
   <div class="pw-theme-switch" role="group" aria-label="Theme" data-theme-switch>
     <button type="button" data-theme-choice="light" aria-label="Light theme" title="Light">…sun icon…</button>
     <button type="button" data-theme-choice="system" aria-label="Use the system theme" title="System">…screen icon…</button>
     <button type="button" data-theme-choice="dark" aria-label="Dark theme" title="Dark">…moon icon…</button>
   </div>
   ```
   (Icons: copy them from `apps/site/partials/header.html`.)
4. **Script:** `import { initThemeSwitch } from '@pagewatt/design/theme'; initThemeSwitch();`
   It sets `aria-pressed` on the active button, saves the choice, and follows other tabs.
   `getTheme()` and `setTheme('light' | 'dark' | 'system')` are exported for custom controls.

Then use only the semantic tokens (`--pw-bg`, `--pw-text`…) for colors, so both themes work with no
extra CSS.

### Embedded UI (consent banner, `<pagewatt-search>`)

These run on other people's sites, so they have **no theme switch**: they follow `prefers-color-scheme`
(the search box also inherits the page's text color). A host page matches its own theme with the
`--pagewatt-*` custom properties (`-bg`, `-text`, `-muted`, `-border`, `-accent`, `-on-accent`, `-link`,
`-focus`, `-bar`, `-font`, `-radius`), documented on pagewatt.com under Docs, Consent and Search widget.
PageWatt's own pages map them to the tokens, e.g. `:root { --pagewatt-text: var(--pw-text); }`.

## Mobile

Every app must work at 360 px wide with nothing overflowing: navigation collapses into a menu,
tables and code scroll inside their own box, and touch targets are at least 40 px
(`@media (pointer: coarse)`). `apps/site` is the reference.

## Rules

- The palette is white, black and blue. The blue accent (`--pw-accent`, #2563eb) is a fill color
  (buttons, highlights, the meter) with white text on it (`--pw-on-accent`, 5.2:1). For blue text use
  `--pw-accent-text`, which keeps 4.5:1 contrast in both themes. Amber means warning only, never brand.
- Keep motion calm: reveal and draw with `--pw-ease-out`, never loop anything the reader didn't start
  except small status indicators (the meter dot).
