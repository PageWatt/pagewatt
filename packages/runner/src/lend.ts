// "Lend compute instead of ads": tells the site what the visitor chose, so it can hide its ads.
//   - window.PageWatt.state() → LendState
//   - events on document: pagewatt:ready, pagewatt:lend, pagewatt:stop (detail: LendState)
//   - class html.pagewatt-lending (hide ad slots with pure CSS)
//   - first-party cookie pagewatt_lend=1 on the site's own domain, so its server can skip ads on the
//     next page load. It holds only the choice: no identifier, never sent to PageWatt.
// "lending" means the visitor chose to lend on this device and this device can do the work. Work
// itself runs only when possible (tab in view, not paused, work available): see `mode`.

export const COOKIE = 'pagewatt_lend';
export const CLASS = 'pagewatt-lending';
const MAX_AGE = 180 * 86400;

/** active: working right now; idle: lending but nothing runs at the moment (hidden tab, no work, resting); paused: the visitor pressed Pause. */
export type LendMode = 'off' | 'active' | 'idle' | 'paused';
export interface LendState { lending: boolean; since: number | null; mode: LendMode }

/** What the runner needs from `document` (a fake one in tests). */
export interface Doc extends EventTarget { cookie: string; documentElement: { classList: DOMTokenList | { toggle(c: string, on?: boolean): boolean } } }

export const hasCookie = (cookie: string) => /(?:^|;\s*)pagewatt_lend=1(?:;|$)/.test(cookie);

/** Sets or clears the cookie and the html class. */
export function writeChoice(doc: Doc, on: boolean, secure: boolean) {
  doc.cookie = on
    ? `${COOKIE}=1; Max-Age=${MAX_AGE}; Path=/; SameSite=Lax${secure ? '; Secure' : ''}`
    : `${COOKIE}=; Max-Age=0; Path=/; SameSite=Lax${secure ? '; Secure' : ''}`;
  doc.documentElement.classList.toggle(CLASS, on);
}

export function emit(doc: Doc, name: 'ready' | 'lend' | 'stop', state: LendState) {
  doc.dispatchEvent(new CustomEvent(`pagewatt:${name}`, { detail: { ...state } }));
}

/** Runner states (Runner.status) → the mode a site sees. */
export function modeOf(runnerState: string): LendMode {
  return runnerState === 'working' || runnerState === 'loading' ? 'active' : runnerState === 'paused' ? 'paused' : 'idle';
}

/** The inline <head> snippet: adds the class before ads render, from the cookie (< 300 bytes). */
export const INLINE_SNIPPET = `<script>/(^|; )${COOKIE}=1/.test(document.cookie)&&document.documentElement.classList.add("${CLASS}")</script>`;
