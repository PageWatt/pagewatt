// Battery and network, as far as the browser tells (SPEC §11). Chrome and Edge report both on Android and
// computers; Safari and Firefox report neither, and then the reading is null, which counts as allowed.
// Only coarse values are read and nothing leaves the page.

import type { DeviceClass, DeviceState } from '@pagewatt/spec';

interface Battery extends EventTarget { charging: boolean; level: number }
interface Connection extends EventTarget { type?: string; saveData?: boolean }
const nav = navigator as Navigator & { getBattery?: () => Promise<Battery>; connection?: Connection };

export interface Power { read(): DeviceState }

/** Starts watching; onChange runs whenever charging, the level or the network changes. */
export async function watchPower(cls: DeviceClass, onChange: () => void): Promise<Power> {
  const battery = await nav.getBattery?.().catch(() => null) ?? null;
  for (const e of ['chargingchange', 'levelchange']) battery?.addEventListener(e, onChange);
  nav.connection?.addEventListener('change', onChange);
  return {
    read() {
      // A computer without a battery reports charging, level 100%: the same as plugged in.
      const charging = battery ? battery.charging : null;
      const level = battery ? Math.round(battery.level * 100) : null;
      const t = nav.connection?.type;
      const network = t === 'wifi' || t === 'ethernet' ? 'wifi' : t === 'cellular' ? 'cellular' : t && t !== 'unknown' ? 'other' : null;
      return { class: cls, charging, level, network, saveData: nav.connection?.saveData === true };
    }
  };
}
