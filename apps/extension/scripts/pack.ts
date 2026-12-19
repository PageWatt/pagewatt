// After vite build: adds the icons to dist/ (the folder to load unpacked) and writes pagewatt-extension.zip for the
// stores. The stores give the extension its id, so that zip has no "key" (it only fixes the id of the unpacked one).
// The same files with the key, so with the id that websites look for, go to apps/site/public/downloads/ for people
// who install it by hand (browsers without a store listing).
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

const here = join(import.meta.dirname, '..'), dist = join(here, 'dist'), brand = join(here, '../../brand/web');
for (const [from, to] of [['favicon-16.png', 'icon-16.png'], ['favicon-32.png', 'icon-32.png'], ['icon-128.png', 'icon-128.png'], ['icon-192.png', 'icon-192.png']] as const) copyFileSync(join(brand, from), join(dist, to));

const files = readdirSync(dist, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
  .map(f => join(f.parentPath, f.name)).sort();
function zipOf(withKey: boolean): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const path of files) {
    const name = Buffer.from(path.slice(dist.length + 1).replace(/\\/g, '/'));
    let data = readFileSync(path);
    if (name.toString() === 'manifest.json') { const { key, ...m } = JSON.parse(data.toString()); data = Buffer.from(JSON.stringify(withKey ? { ...m, key } : m, null, 2)); }
    const packed = deflateRawSync(data, { level: 9 });
    // Fields shared by the local and the central header: version, flags, deflate, a fixed date (1 Jan 2026), sizes.
    const h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0); h.writeUInt16LE(8, 4); h.writeUInt16LE(((2026 - 1980) << 9) | (1 << 5) | 1, 8);
    h.writeUInt32LE(crc32(data), 10); h.writeUInt32LE(packed.length, 14); h.writeUInt32LE(data.length, 18); h.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), h, name, packed]);
    const tail = Buffer.alloc(14); tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00'), h, tail, name]));
    parts.push(local); offset += local.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1'); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}
const zip = zipOf(false);
writeFileSync(join(here, 'pagewatt-extension.zip'), zip);
writeFileSync(join(here, '../site/public/downloads/pagewatt-extension.zip'), zipOf(true));
console.log(`pagewatt-extension.zip: ${files.length} files, ${(zip.length / 1024).toFixed(1)} KB`);
