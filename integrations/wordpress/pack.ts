// Writes the plugin's zip for "Plugins, Add New, Upload Plugin": node integrations/wordpress/pack.ts
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zip } from '../../scripts/zip.ts';

const here = import.meta.dirname, out = join(here, '../../apps/site/public/downloads/pagewatt-wordpress.zip');
const files = [...readdirSync(join(here, 'pagewatt')).sort().map(f => ({ name: `pagewatt/${f}`, path: join(here, 'pagewatt', f) })), { name: 'pagewatt/LICENSE', path: join(here, '../../LICENSE') }];
// Text files with Unix line ends, whatever the checkout uses.
const data = zip(files.map(f => ({ name: f.name, data: Buffer.from(readFileSync(f.path, 'utf8').replace(/\r\n/g, '\n')) })));
writeFileSync(out, data);
console.log(`pagewatt-wordpress.zip: ${files.length} files, ${(data.length / 1024).toFixed(1)} KB`);
