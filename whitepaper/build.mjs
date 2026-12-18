// Builds the whitepaper PDF and copies it to the site: apps/site/public/pagewatt-whitepaper.pdf.
// Usage (from the repo root): node whitepaper/build.mjs
// Uses Tectonic if found (PATH, TECTONIC env var, or %USERPROFILE%\tools\tectonic), else latexmk -pdf.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const here = import.meta.dirname;
const tex = 'pagewatt.tex';
const pdf = join(here, 'pagewatt.pdf');
const target = join(here, '..', 'apps', 'site', 'public', 'pagewatt-whitepaper.pdf');

/** True when `cmd --version` runs. */
const works = cmd => spawnSync(cmd, ['--version'], { stdio: 'ignore', shell: false }).status === 0;

function tectonic() {
  const exe = process.platform === 'win32' ? 'tectonic.exe' : 'tectonic';
  const candidates = [process.env.TECTONIC, 'tectonic', join(homedir(), 'tools', 'tectonic', exe)].filter(Boolean);
  return candidates.find(c => works(c));
}

const run = (cmd, args) => {
  console.log(`> ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: here, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
};

const t = tectonic();
if (t) run(t, [tex]);
else if (works('latexmk')) run('latexmk', ['-pdf', '-interaction=nonstopmode', '-halt-on-error', tex]);
else {
  console.error('Neither tectonic nor latexmk was found. Install Tectonic (https://tectonic-typesetting.github.io) or a TeX distribution.');
  process.exit(1);
}

if (!existsSync(pdf)) { console.error(`No ${pdf} after the build.`); process.exit(1); }
mkdirSync(dirname(target), { recursive: true });
copyFileSync(pdf, target);
console.log(`Copied to ${target}. The site links to it on its next build (flag "whitepaper").`);
