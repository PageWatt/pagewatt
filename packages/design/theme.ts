// PageWatt theme switch: light, dark or system (follows prefers-color-scheme). The choice is kept in
// localStorage ("pw-theme") on the app's own origin and applied before first paint by theme-head.js.
//
// Markup (any element with data-theme-switch; buttons inside carry data-theme-choice):
//   <div class="pw-theme-switch" role="group" aria-label="Theme" data-theme-switch>
//     <button type="button" data-theme-choice="light" aria-label="Light theme">…</button>
//     <button type="button" data-theme-choice="system" aria-label="System theme">…</button>
//     <button type="button" data-theme-choice="dark" aria-label="Dark theme">…</button>
//   </div>
// Then call initThemeSwitch() once.

export type ThemeChoice = 'light' | 'dark' | 'system';
const KEY = 'pw-theme';

export function getTheme(): ThemeChoice {
  try {
    const t = localStorage.getItem(KEY);
    return t === 'light' || t === 'dark' ? t : 'system';
  } catch { return 'system'; }
}

export function setTheme(choice: ThemeChoice) {
  const root = document.documentElement;
  if (choice === 'system') delete root.dataset.theme; else root.dataset.theme = choice;
  try { if (choice === 'system') localStorage.removeItem(KEY); else localStorage.setItem(KEY, choice); } catch { /* private mode */ }
  sync(choice);
}

function sync(choice: ThemeChoice) {
  document.querySelectorAll<HTMLElement>('[data-theme-choice]').forEach(b =>
    b.setAttribute('aria-pressed', String(b.dataset.themeChoice === choice)));
  // Browser UI color follows the theme actually shown.
  const dark = choice === 'dark' || (choice === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.style.colorScheme = choice === 'system' ? '' : (dark ? 'dark' : 'light');
}

export function initThemeSwitch() {
  document.querySelectorAll<HTMLElement>('[data-theme-choice]').forEach(b =>
    b.addEventListener('click', () => setTheme((b.dataset.themeChoice as ThemeChoice) ?? 'system')));
  // Another tab of the same app changed it.
  window.addEventListener('storage', e => { if (e.key === KEY) setTheme(getTheme()); });
  sync(getTheme());
}
