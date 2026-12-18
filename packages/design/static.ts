// The theme for static sites built by a Node script, not by Vite (apps/demo, apps/testsite): the same
// tokens, switch styles and scripts as the Vite apps, as strings to write into the pages.

import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const noComments = (js: string) => js.replace(/\/\*[\s\S]*?\*\//g, '').trim();

/** For the top of <head>, before any stylesheet: applies the saved theme before first paint. */
export const themeHeadScript = () => `<script>${noComments(read('./theme-head.js'))}</script>`;

/** tokens.css and theme-switch.css, to put at the start of the site's stylesheet. */
export const themeCss = () => `${read('./tokens.css')}\n${read('./theme-switch.css')}\n`;

/** theme.ts as a plain browser script that wires every [data-theme-switch] on the page. */
export function themeSwitchScript(): string {
  const js = stripTypeScriptTypes(read('./theme.ts')).replace(/^export /gm, '');
  return `(function(){\n${js}\ninitThemeSwitch();\n})();\n`;
}

/** The light / system / dark control (same markup and icons as apps/site). */
export const themeSwitchHtml = `<div class="pw-theme-switch" role="group" aria-label="Theme" data-theme-switch>`
  + `<button type="button" data-theme-choice="light" aria-label="Light theme" title="Light"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/></svg></button>`
  + `<button type="button" data-theme-choice="system" aria-label="Use the system theme" title="System"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8.5 20h7M12 16.5V20"/></svg></button>`
  + `<button type="button" data-theme-choice="dark" aria-label="Dark theme" title="Dark"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z"/></svg></button>`
  + `</div>`;
