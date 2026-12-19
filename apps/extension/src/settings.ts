// The person's choice, kept in this browser only (chrome.storage.local).

/** ask: each site asks, as without the extension. all: lend on every PageWatt site. never: no site asks. */
export type Mode = 'ask' | 'all' | 'never';
export interface Settings { mode: Mode; exchange: boolean; market: boolean; cap: number; limitGB: number }
export const DEFAULTS: Settings = { mode: 'ask', exchange: true, market: true, cap: 30, limitGB: 2 };
export const LIMITS_GB = [1, 2, 5, 10];

/** Stored or typed values → valid settings; anything unexpected falls back to the default, and so to "ask". */
export function readSettings(v: unknown): Settings {
  const s = (v && typeof v === 'object' ? v : {}) as Partial<Settings>;
  return {
    mode: s.mode === 'all' || s.mode === 'never' ? s.mode : 'ask',
    exchange: typeof s.exchange === 'boolean' ? s.exchange : DEFAULTS.exchange,
    market: typeof s.market === 'boolean' ? s.market : DEFAULTS.market,
    cap: typeof s.cap === 'number' && s.cap >= 5 && s.cap <= 100 ? Math.round(s.cap) : DEFAULTS.cap,
    limitGB: LIMITS_GB.includes(s.limitGB as number) ? s.limitGB! : DEFAULTS.limitGB
  };
}

/** What a PageWatt site learns: the choice, the kinds of work (the runner's consent scopes) and the GPU limit. Nothing else. */
export function choiceOf(s: Settings): { mode: Mode; scope: string[]; cap: number } {
  if (s.mode !== 'all') return { mode: s.mode, scope: [], cap: 0 };
  return { mode: 'all', scope: ['own', 'platform', ...(s.exchange ? ['exchange'] : []), ...(s.market ? ['market'] : [])], cap: s.cap };
}
