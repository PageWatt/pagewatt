export * from './ckks.ts';
export * from './node.ts';
export * from './model.ts';
export * from './job.ts';

/** Duplicate check: honest contributors return byte-identical ciphertexts (evaluation is deterministic). */
export function sameResult(a: string, b: string): boolean {
  return a === b;
}

/** sha256 hex of base64-encoded bytes, e.g. the evaluation key pinned in the job. */
export async function sha256B64(s: string): Promise<string> {
  const { bytes } = await import('./ckks.ts');
  const h = await crypto.subtle.digest('SHA-256', bytes(s) as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
