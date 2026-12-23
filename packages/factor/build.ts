// Builds the reviewed runtime file served at cdn.pagewatt.com/runtimes/ and prints its sha256, which
// packages/spec/src/math.ts pins. Change the version (here and there) whenever the code changes.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
export const VERSION = '1.0.0';
const here = import.meta.dirname, out = join(here, 'runtime', `trial-factor-${VERSION}.js`);
const bin = join(here, '..', '..', 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.CMD' : 'esbuild');
execFileSync(bin, [join(here, 'src', 'runtime.ts'), '--bundle', '--format=esm', '--minify', '--target=es2022', '--legal-comments=none', `--outfile=${out}`], { stdio: 'inherit', shell: process.platform === 'win32' });
console.log(out, createHash('sha256').update(readFileSync(out)).digest('hex'));
