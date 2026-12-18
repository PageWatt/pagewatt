// Builds the desktop worker downloads into apps/site/public/downloads/:
//   pagewatt-worker.exe   Windows launcher (C# 5, compiled with the csc.exe that ships with Windows' .NET Framework 4.x)
//   pagewatt-worker       Linux launcher (a Python 3 script, copied)
//   SHA256SUMS.txt        checksums shown on pagewatt.com/download/
// Run on Windows: node apps/desktop/build.mjs
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const here = import.meta.dirname;
const out = join(here, '../site/public/downloads');
const build = join(here, 'dist');
mkdirSync(out, { recursive: true });
mkdirSync(build, { recursive: true });

// The tray and file icon: an .ico holding the brand PNGs as they are (PNG entries, Windows Vista and later).
const pngs = [16, 32, 192].map(size => ({ size, data: readFileSync(join(here, '../../brand/web', size === 192 ? 'icon-192.png' : `favicon-${size}.png`)) }));
const header = Buffer.alloc(6 + 16 * pngs.length);
header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
let offset = header.length;
pngs.forEach((p, i) => {
  const e = 6 + 16 * i;
  header.writeUInt8(p.size >= 256 ? 0 : p.size, e); header.writeUInt8(p.size >= 256 ? 0 : p.size, e + 1);
  header.writeUInt16LE(1, e + 4); header.writeUInt16LE(32, e + 6);
  header.writeUInt32LE(p.data.length, e + 8); header.writeUInt32LE(offset, e + 12);
  offset += p.data.length;
});
const ico = join(build, 'pagewatt.ico');
writeFileSync(ico, Buffer.concat([header, ...pngs.map(p => p.data)]));

const csc = 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe';
if (!existsSync(csc)) throw new Error('csc.exe not found: build the Windows launcher on Windows (any 10/11 has it).');
const exe = join(build, 'pagewatt-worker.exe');
execFileSync(csc, ['/nologo', '/target:winexe', '/optimize+', `/win32icon:${ico}`, `/out:${exe}`,
  '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll', join(here, 'windows/PageWattWorker.cs')], { stdio: 'inherit' });

copyFileSync(exe, join(out, 'pagewatt-worker.exe'));
copyFileSync(join(here, 'linux/pagewatt-worker'), join(out, 'pagewatt-worker'));
const sum = f => createHash('sha256').update(readFileSync(join(out, f))).digest('hex');
const files = ['pagewatt-worker.exe', 'pagewatt-worker'];
writeFileSync(join(out, 'SHA256SUMS.txt'), files.map(f => `${sum(f)}  ${f}`).join('\n') + '\n');
// The download page shows the checksums: refresh them there.
const page = join(here, '../site/download/index.html');
writeFileSync(page, files.reduce((html, f) => html.replace(new RegExp(`(<!--sha:${f.replace('.', '\\.')}-->)[0-9a-f]*(<!--/sha-->)`), `$1${sum(f)}$2`), readFileSync(page, 'utf8')));
for (const f of files) console.log(`${f}  ${readFileSync(join(out, f)).length} bytes  sha256 ${sum(f)}`);
