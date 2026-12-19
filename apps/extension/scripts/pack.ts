// After vite build: adds the icons to dist/ (the folder to load unpacked) and writes pagewatt-extension.zip for the
// stores. The stores give the extension its id, so that zip has no "key" (it only fixes the id of the unpacked one).
// The same files with the key, so with the id that websites look for, go to apps/site/public/downloads/ for people
// who install it by hand (browsers without a store listing).
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zip } from '../../../scripts/zip.ts';

const here = join(import.meta.dirname, '..'), dist = join(here, 'dist'), brand = join(here, '../../brand/web');
for (const [from, to] of [['favicon-16.png', 'icon-16.png'], ['favicon-32.png', 'icon-32.png'], ['icon-128.png', 'icon-128.png'], ['icon-192.png', 'icon-192.png']] as const) copyFileSync(join(brand, from), join(dist, to));

const files = readdirSync(dist, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
  .map(f => join(f.parentPath, f.name)).sort();
const zipOf = (withKey: boolean) => zip(files.map(path => {
  const name = path.slice(dist.length + 1).replace(/\\/g, '/'), data = readFileSync(path);
  if (name !== 'manifest.json') return { name, data };
  const { key, ...m } = JSON.parse(data.toString());
  return { name, data: Buffer.from(JSON.stringify(withKey ? { ...m, key } : m, null, 2)) };
}));
const store = zipOf(false);
writeFileSync(join(here, 'pagewatt-extension.zip'), store);
writeFileSync(join(here, '../site/public/downloads/pagewatt-extension.zip'), zipOf(true));
console.log(`pagewatt-extension.zip: ${files.length} files, ${(store.length / 1024).toFixed(1)} KB`);
