// End-to-end encryption for the private fleet (SPEC.md §6.5, deployment mode 1). WebCrypto only.
//
// - Each enrolled device makes an ECDH P-256 key pair in the member's browser. The private key never
//   leaves the device (non-extractable, kept in IndexedDB). The platform stores the public key.
// - The organization's data key (AES-GCM 256) is made in an admin's browser and wrapped for each device:
//   ephemeral ECDH with the device's public key → HKDF-SHA-256 → AES-KW. The platform stores only
//   wrapped copies and can't unwrap them.
// - Inputs are encrypted on the customer's side ("pwenc:v1:<version>:<base64 iv+ciphertext>"), decrypted
//   only in an enrolled member's browser, and results are encrypted back before they are submitted.
// - Removing a member's device rotates the key: a new version is wrapped for the remaining devices only.

export const ENC_PREFIX = 'pwenc:v1:';
const WRAP_INFO = 'pagewatt-fleet-wrap-v1';

const b64 = (b: ArrayBuffer | Uint8Array) => {
  const u = b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const utf8 = new TextEncoder(), fromUtf8 = new TextDecoder();
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;

/** A device's key pair. Keep privateKey in IndexedDB (a CryptoKey survives structured cloning). */
export interface DeviceKeys { publicJwk: JsonWebKey; privateKey: CryptoKey }
/** The data key wrapped for one device: all the platform ever stores. */
export interface WrappedKey { version: number; epk: JsonWebKey; wrapped: string }

export async function generateDeviceKeys(): Promise<DeviceKeys> {
  const pair = await crypto.subtle.generateKey(ECDH, false, ['deriveBits']) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey;
  return { publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, privateKey: pair.privateKey };
}

/** A device's id: the first 22 characters of the SHA-256 of its public key, base64url. */
export async function deviceId(publicJwk: JsonWebKey): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', utf8.encode(`${publicJwk.crv}|${publicJwk.x}|${publicJwk.y}`));
  return b64(h).replace(/\+/g, '-').replace(/\//g, '_').slice(0, 22);
}

/** A public key as the platform accepts it: P-256, x and y only (no private part). */
export function isPublicDeviceKey(k: unknown): k is JsonWebKey {
  if (typeof k !== 'object' || k === null) return false;
  const j = k as Record<string, unknown>;
  return j.kty === 'EC' && j.crv === 'P-256' && typeof j.x === 'string' && typeof j.y === 'string' && !('d' in j)
    && Object.keys(j).every(x => ['kty', 'crv', 'x', 'y', 'ext', 'key_ops'].includes(x));
}

/** A wrapped key as the platform accepts it: an ephemeral public key and 40 bytes (AES-KW of a 256-bit key). */
export function isWrappedKey(w: unknown): w is WrappedKey {
  if (typeof w !== 'object' || w === null) return false;
  const r = w as Record<string, unknown>;
  if (!Number.isInteger(r.version) || (r.version as number) < 1 || !isPublicDeviceKey(r.epk) || typeof r.wrapped !== 'string') return false;
  try { return unb64(r.wrapped).length === 40; } catch { return false; }
}

export async function newDataKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']) as Promise<CryptoKey>;
}

async function kek(privateKey: CryptoKey, publicJwk: JsonWebKey, version: number, usage: 'wrapKey' | 'unwrapKey'): Promise<CryptoKey> {
  const pub = await crypto.subtle.importKey('jwk', publicJwk, ECDH, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: pub } as unknown as Parameters<SubtleCrypto['deriveBits']>[0], privateKey, 256);
  const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: utf8.encode(`${WRAP_INFO}|${version}`) },
    hk, { name: 'AES-KW', length: 256 }, false, [usage]);
}

/** Wraps the data key for one device (run in an admin's browser, which holds the plain key). */
export async function wrapFor(dataKey: CryptoKey, devicePublicJwk: JsonWebKey, version: number): Promise<WrappedKey> {
  const eph = await crypto.subtle.generateKey(ECDH, true, ['deriveBits']) as CryptoKeyPair;
  const wrapped = await crypto.subtle.wrapKey('raw', dataKey, await kek(eph.privateKey, devicePublicJwk, version, 'wrapKey'), 'AES-KW');
  const e = await crypto.subtle.exportKey('jwk', eph.publicKey) as JsonWebKey;
  return { version, epk: { kty: e.kty, crv: e.crv, x: e.x, y: e.y }, wrapped: b64(wrapped) };
}

/** Unwraps the data key on the device it was wrapped for. Extractable, so an admin's device can wrap it for new devices. */
export async function unwrap(w: WrappedKey, devicePrivateKey: CryptoKey): Promise<CryptoKey> {
  return crypto.subtle.unwrapKey('raw', unb64(w.wrapped), await kek(devicePrivateKey, w.epk, w.version, 'unwrapKey'), 'AES-KW',
    { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

/** Encrypts text (an input, or a JSON result) with the data key of `version`. */
export async function encryptText(key: CryptoKey, version: number, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(`${ENC_PREFIX}${version}`) }, key, utf8.encode(text)));
  const all = new Uint8Array(12 + ct.length); all.set(iv); all.set(ct, 12);
  return `${ENC_PREFIX}${version}:${b64(all)}`;
}

/** The key version an encrypted value needs, or null when it is not one. */
export function versionOf(s: unknown): number | null {
  if (typeof s !== 'string' || !s.startsWith(ENC_PREFIX)) return null;
  const m = /^pwenc:v1:(\d{1,6}):[A-Za-z0-9+/]+=*$/.exec(s);
  return m ? Number(m[1]) : null;
}
export const isEncrypted = (s: unknown): s is string => versionOf(s) !== null;

export async function decryptText(keys: Map<number, CryptoKey> | CryptoKey, s: string): Promise<string> {
  const version = versionOf(s);
  if (version === null) throw new Error('not an encrypted value');
  const key = keys instanceof Map ? keys.get(version) : keys;
  if (!key) throw new Error(`no data key version ${version} on this device`);
  const all = unb64(s.slice(s.indexOf(':', ENC_PREFIX.length) + 1));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.subarray(0, 12), additionalData: utf8.encode(`${ENC_PREFIX}${version}`) }, key, all.subarray(12));
  return fromUtf8.decode(pt);
}

/** A file (audio, image) as an encrypted input: the encrypted data: URL. Fits in a task up to ~1.5 MB. */
export async function encryptFile(key: CryptoKey, version: number, bytes: Uint8Array, mime: string): Promise<string> {
  return encryptText(key, version, `data:${mime};base64,${b64(bytes)}`);
}

/** A result as submitted to the platform: only ciphertext. */
export async function encryptResult(key: CryptoKey, version: number, output: unknown): Promise<{ enc: string }> {
  return { enc: await encryptText(key, version, JSON.stringify(output)) };
}
export async function decryptResult(keys: Map<number, CryptoKey> | CryptoKey, r: { enc: string }): Promise<unknown> {
  return JSON.parse(await decryptText(keys, r.enc));
}
