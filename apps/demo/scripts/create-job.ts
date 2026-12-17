// Creates the demo's search-index job on the platform and records its id in env/<env>.json.
// Usage: node scripts/create-job.ts <env>. Token: apps/platform/.dev.vars (local) or .prod.vars (prod).

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const app = join(import.meta.dirname, '..');
const envName = process.argv[2] ?? 'local';
const envFile = join(app, 'env', `${envName}.json`);
const env = JSON.parse(readFileSync(envFile, 'utf8'));
const vars = readFileSync(join(app, '..', 'platform', envName === 'local' ? '.dev.vars' : '.prod.vars'), 'utf8');
const token = vars.match(/ADMIN_TOKEN=(.+)/)?.[1]?.trim();
if (!token) throw new Error('no ADMIN_TOKEN found');

const r = await fetch(`${env.api}/v1/sites/${env.site}/jobs`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  body: readFileSync(join(app, 'job-request.json'), 'utf8')
});
const out = await r.json();
if (!r.ok) { console.error(r.status, out); process.exit(1); }
env.job = out.id;
writeFileSync(envFile, JSON.stringify(env, null, 2) + '\n');
console.log(`job ${out.id} created on ${env.api} for site ${env.site}`);
