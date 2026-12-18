// This browser's fleet identity, shared by the dashboard and the overnight app (each origin has its own).
// The device key pair lives in IndexedDB: the private CryptoKey is stored as an object and never exported.
// The contributor key is the runner's local random key (fleet tokens are bound to it).

import { generateDeviceKeys, unwrap, type DeviceKeys, type WrappedKey } from './crypto.ts';

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('pagewatt-fleet', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('keys');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function stored<T>(key: string, value?: T): Promise<T | undefined> {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('keys', value === undefined ? 'readonly' : 'readwrite');
    const st = tx.objectStore('keys');
    const r = value === undefined ? st.get(key) : st.put(value, key);
    r.onsuccess = () => resolve(value ?? r.result as T);
    r.onerror = () => reject(r.error);
  });
}

/** This browser's device key pair, made on first use. */
export async function deviceKeys(): Promise<DeviceKeys> {
  let k = await stored<DeviceKeys>('device');
  if (!k) { k = await generateDeviceKeys(); await stored('device', k); }
  return k;
}

/** The runner's local contributor key (the same one runner.js keeps in localStorage). */
export function contributorKey(): string {
  let k = localStorage.getItem('pagewatt:key');
  if (!k || !/^[A-Za-z0-9_-]{16,64}$/.test(k)) {
    k = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18)))).replace(/\+/g, '-').replace(/\//g, '_');
    localStorage.setItem('pagewatt:key', k);
  }
  return k;
}

/** Unwraps the organization's data keys for this device, by version. */
export async function unwrapAll(wraps: WrappedKey[], keys: DeviceKeys): Promise<Map<number, CryptoKey>> {
  const out = new Map<number, CryptoKey>();
  for (const w of wraps) out.set(w.version, await unwrap(w, keys.privateKey));
  return out;
}
