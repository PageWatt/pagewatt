// Makes the Ed25519 key that signs market receipts and prints the private key (JWK) to stdout,
// for piping straight into the secret, never into a file:
//   node scripts/receipt-key.ts | npx wrangler secret put RECEIPT_KEY
// The public half is then served at https://api.pagewatt.com/v1/market/key.
// Replacing the key makes old receipts unverifiable with the new one: keep the old public key published.

const { privateKey } = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
const jwk = await crypto.subtle.exportKey('jwk', privateKey) as JsonWebKey;
process.stdout.write(JSON.stringify({ ...jwk, kid: new Date().toISOString().slice(0, 10) }));
