// Time-based one-time passwords (RFC 6238: HMAC-SHA-1, 6 digits, 30 s steps), with WebCrypto only.
// Also: base32 (RFC 4648) for the shared secret, AES-GCM to keep secrets encrypted at rest, recovery codes.

export const STEP_SECONDS = 30;
export const DIGITS = 6;
/** Codes from one step before or after the current one are accepted (clock drift). */
export const WINDOW = 1;

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Uint8Array {
  const clean = s.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const c of clean) {
    const i = B32.indexOf(c);
    if (i < 0) throw new Error('invalid base32');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}

/** A new 160-bit secret, base32 (what authenticator apps expect). */
export const newSecret = () => base32Encode(crypto.getRandomValues(new Uint8Array(20)));

/** RFC 4226 HOTP value for a counter. */
export async function hotp(secret: Uint8Array, counter: number, digits = DIGITS, hash: 'SHA-1' | 'SHA-256' | 'SHA-512' = 'SHA-1'): Promise<string> {
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash }, false, ['sign']);
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setUint32(0, Math.floor(counter / 2 ** 32));
  new DataView(msg.buffer).setUint32(4, counter >>> 0);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const o = mac[mac.length - 1]! & 15;
  const n = ((mac[o]! & 0x7f) << 24) | (mac[o + 1]! << 16) | (mac[o + 2]! << 8) | mac[o + 3]!;
  return String(n % 10 ** digits).padStart(digits, '0');
}

export const stepAt = (ms: number) => Math.floor(ms / 1000 / STEP_SECONDS);

/**
 * The step a code matches (current ±WINDOW), or null. Steps at or before `lastStep` are refused, so a
 * code can't be used twice (replay protection): the caller stores the returned step.
 */
export async function verifyTotp(secretB32: string, code: string, nowMs: number, lastStep: number | null = null): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const secret = base32Decode(secretB32), now = stepAt(nowMs);
  for (let d = -WINDOW; d <= WINDOW; d++) {
    const step = now + d;
    if (lastStep !== null && step <= lastStep) continue;
    if (timingSafeEqual(await hotp(secret, step), code)) return step;
  }
  return null;
}

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/** otpauth:// URI for authenticator apps (and the QR code). */
export function otpauthUri(secret: string, account: string, issuer = 'PageWatt'): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
}

// ---- Encryption at rest ----

const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

/** AES-256-GCM key derived from the TOTP_KEY secret (SHA-256 of it, so any long random string works). */
async function aesKey(secret: string) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(secret));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** "v1.<iv>.<ciphertext>" (base64). aad binds the ciphertext to its account (can't be moved to another row). */
export async function encryptSecret(keySecret: string, plain: string, aad: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, await aesKey(keySecret), enc.encode(plain)));
  return `v1.${b64(iv)}.${b64(ct)}`;
}
export async function decryptSecret(keySecret: string, stored: string, aad: string): Promise<string> {
  const [v, iv, ct] = stored.split('.');
  if (v !== 'v1' || !iv || !ct) throw new Error('unknown secret format');
  return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv), additionalData: enc.encode(aad) }, await aesKey(keySecret), unb64(ct)));
}

// ---- Recovery codes ----

/** Ten one-time codes such as "k7qm-2xfp-9c": 50 bits each, no ambiguous letters. */
export function recoveryCodes(n = 10): string[] {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: n }, () => {
    const r = crypto.getRandomValues(new Uint8Array(10));
    const s = [...r].map(x => alphabet[x % alphabet.length]).join('');
    return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
  });
}
/** Recovery codes are compared without dashes, spaces or case. */
export const normalizeRecovery = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
