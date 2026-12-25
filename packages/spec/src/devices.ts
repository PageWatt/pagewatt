// Which devices lend, and how much (SPEC §11, decided 25 Dec 2026): computers plugged in or on battery,
// phones and tablets, on any network. A site sets its rules in its snippet (data-* attributes, parsePolicy);
// the visitor can tighten them in the meter. A reading the browser can't give (battery on Safari, network
// type outside Chrome) counts as allowed: only a known state can pause work.

/** A computer (desktop or laptop) or a phone or tablet. */
export type DeviceClass = 'desktop' | 'mobile';

/** Default caps per device type, in percent. Changing them here changes every site that sets nothing. */
export const DEFAULT_CAPS = { plugged: 30, battery: 15, mobile: 10 } as const;
/** The most a site may set for phones and tablets (heat, battery). */
export const MOBILE_CAP_MAX = 30;

export interface DevicePolicy {
  /** Caps in percent: a computer plugged in, a computer on battery, a phone or tablet. */
  caps: { plugged: number; battery: number; mobile: number };
  /** Computers lend while on battery (laptops unplugged). */
  battery: boolean;
  /** Phones and tablets: off, only while charging, or also on battery. */
  mobile: 'off' | 'charging' | 'on';
  /** Work pauses when a known battery level falls below this (percent): computers, phones and tablets. */
  minBattery: { desktop: number; mobile: number };
  /** Work may run on mobile data (4G, 5G). */
  mobileData: boolean;
  /** The most one AI model may download on mobile data, in MB (models already cached always run). */
  mobileDataMB: number;
}

export const DEFAULT_POLICY: DevicePolicy = {
  caps: { ...DEFAULT_CAPS },
  battery: true,
  mobile: 'on',
  minBattery: { desktop: 30, mobile: 50 },
  mobileData: true,
  mobileDataMB: 50
};

/** What the browser reports now. null: it can't tell (counts as allowed). */
export interface DeviceState {
  class: DeviceClass;
  /** true charging, false on battery, null unknown (no Battery API, or a computer without a battery). */
  charging: boolean | null;
  /** Battery level in percent, or null. */
  level: number | null;
  /** Connection type, or null when the browser doesn't say. */
  network: 'wifi' | 'cellular' | 'other' | null;
  /** The visitor turned data saver on. */
  saveData: boolean;
}

/** The visitor's own stricter choices, from the meter. */
export interface VisitorPrefs { chargingOnly?: boolean; wifiOnly?: boolean }

export type Decision =
  | { ok: true; cap: number; /** Download budget per model, when tighter than the usual one (mobile data). */ budgetMB?: number }
  | { ok: false; reason: string };

/** The cap for this device type and power state (also shown while work waits). */
export function capOf(p: DevicePolicy, s: DeviceState): number {
  if (s.class === 'mobile') return Math.min(p.caps.mobile, MOBILE_CAP_MAX);
  return s.charging === false ? Math.min(p.caps.battery, p.caps.plugged) : p.caps.plugged;
}

/** Whether work may run on this device now, and at what cap. Pure: the runner calls it on every change. */
export function mayRun(p: DevicePolicy, s: DeviceState, prefs: VisitorPrefs = {}): Decision {
  const mobile = s.class === 'mobile';
  if (mobile && p.mobile === 'off') return { ok: false, reason: 'This site does not use phones and tablets' };
  if (s.saveData) return { ok: false, reason: 'Paused: data saver is on' };
  const onBattery = s.charging === false;
  if (onBattery) {
    if (prefs.chargingOnly || (mobile && p.mobile === 'charging')) return { ok: false, reason: 'Waiting for the charger' };
    if (!mobile && !p.battery) return { ok: false, reason: 'Paused while this computer runs on battery' };
    const min = mobile ? p.minBattery.mobile : p.minBattery.desktop;
    if (s.level !== null && s.level < min) return { ok: false, reason: `Paused: battery below ${min}%` };
  }
  let budgetMB: number | undefined;
  if (s.network === 'cellular') {
    if (prefs.wifiOnly || !p.mobileData) return { ok: false, reason: 'Paused on mobile data' };
    budgetMB = p.mobileDataMB;
  }
  const cap = capOf(p, s);
  return budgetMB === undefined ? { ok: true, cap } : { ok: true, cap, budgetMB };
}

const pct = (v: string | undefined, lo: number, hi: number) => {
  if (!v || !/^\d{1,3}$/.test(v.trim())) return undefined;
  return Math.min(hi, Math.max(lo, Number(v)));
};
const flag = (v: string | undefined) => v === 'on' ? true : v === 'off' ? false : undefined;

/**
 * A site's rules from its snippet's data-* attributes (dataset names), invalid values dropped:
 * data-cap (computer plugged in), data-cap-battery, data-cap-mobile, data-battery (on/off),
 * data-mobile (on/charging/off), data-min-battery, data-min-battery-mobile, data-mobile-data (on/off),
 * data-mobile-data-mb.
 */
export function parsePolicy(d: Record<string, string | undefined>): DevicePolicy {
  const p: DevicePolicy = { ...DEFAULT_POLICY, caps: { ...DEFAULT_POLICY.caps }, minBattery: { ...DEFAULT_POLICY.minBattery } };
  p.caps.plugged = pct(d.cap, 5, 100) ?? p.caps.plugged;
  p.caps.battery = pct(d.capBattery, 5, 100) ?? Math.min(p.caps.battery, p.caps.plugged);
  p.caps.mobile = pct(d.capMobile, 5, MOBILE_CAP_MAX) ?? p.caps.mobile;
  p.battery = flag(d.battery) ?? p.battery;
  if (d.mobile === 'on' || d.mobile === 'charging' || d.mobile === 'off') p.mobile = d.mobile;
  p.minBattery.desktop = pct(d.minBattery, 0, 95) ?? p.minBattery.desktop;
  p.minBattery.mobile = pct(d.minBatteryMobile, 0, 95) ?? p.minBattery.mobile;
  p.mobileData = flag(d.mobileData) ?? p.mobileData;
  const mb = d.mobileDataMb?.trim();
  if (mb && /^\d{1,4}$/.test(mb)) p.mobileDataMB = Math.min(2000, Number(mb));
  return p;
}
