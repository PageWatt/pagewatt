import { describe, expect, it } from 'vitest';
import {
  decryptResult, decryptText, deviceId, encryptResult, encryptText, generateDeviceKeys, isPublicDeviceKey, isWrappedKey,
  newDataKey, unwrap, wrapFor
} from '../src/crypto.ts';

describe('fleet keys', () => {
  it('a data key wrapped for a device unwraps only there', async () => {
    const a = await generateDeviceKeys(), b = await generateDeviceKeys();
    const key = await newDataKey();
    const w = await wrapFor(key, a.publicJwk, 1);
    expect(isWrappedKey(w)).toBe(true);
    expect(isPublicDeviceKey(a.publicJwk)).toBe(true);
    const k = await unwrap(w, a.privateKey);
    const ct = await encryptText(key, 1, 'quarterly salaries');
    expect(await decryptText(k, ct)).toBe('quarterly salaries');
    await expect(unwrap(w, b.privateKey)).rejects.toThrow();
  });
  it('ciphertext hides the text, is fresh each time, and refuses tampering and the wrong version', async () => {
    const key = await newDataKey();
    const a = await encryptText(key, 3, 'Marie Curie, payroll'), b = await encryptText(key, 3, 'Marie Curie, payroll');
    expect(a).not.toBe(b);
    expect(a).not.toMatch(/Marie|payroll/);
    expect(a.startsWith('pwenc:v1:3:')).toBe(true);
    await expect(decryptText(key, a.replace('pwenc:v1:3:', 'pwenc:v1:4:'))).rejects.toThrow();
    const keys = new Map([[3, key]]);
    expect(await decryptResult(keys, await encryptResult(key, 3, { text: 'ok' }))).toEqual({ text: 'ok' });
  });
  it('rotation: a removed device cannot read the new version', async () => {
    const stays = await generateDeviceKeys(), leaves = await generateDeviceKeys();
    const v1 = await newDataKey(), v2 = await newDataKey();
    const forLeaver = await unwrap(await wrapFor(v1, leaves.publicJwk, 1), leaves.privateKey);
    const forStayer = await unwrap(await wrapFor(v2, stays.publicJwk, 2), stays.privateKey);
    const ct = await encryptText(v2, 2, 'after the removal');
    expect(await decryptText(forStayer, ct)).toBe('after the removal');
    await expect(decryptText(forLeaver, ct)).rejects.toThrow();
  });
  it('device ids are stable and the platform refuses private keys', async () => {
    const a = await generateDeviceKeys();
    expect(await deviceId(a.publicJwk)).toBe(await deviceId({ ...a.publicJwk }));
    expect(isPublicDeviceKey({ ...a.publicJwk, d: 'secret' })).toBe(false);
  });
});
