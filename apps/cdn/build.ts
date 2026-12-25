// Collects the built browser files into dist/ for cdn.pagewatt.com.
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const here = import.meta.dirname, root = join(here, '..', '..'), dist = join(here, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);
copyFileSync(join(root, 'packages', 'runner', 'dist', 'runner.js'), join(dist, 'runner.js'));
// The sandbox, pinned by hash in runner.js and loaded once work starts; named by its hash (src/worker-remote.ts).
const worker = readFileSync(join(root, 'packages', 'runner', 'dist', 'worker.js'));
copyFileSync(join(root, 'packages', 'runner', 'dist', 'worker.js'), join(dist, `worker-${createHash('sha256').update(worker).digest('hex').slice(0, 16)}.js`));
copyFileSync(join(root, 'packages', 'runner', 'dist', 'manage.js'), join(dist, 'manage.js')); // "Manage downloads", loaded on demand
copyFileSync(join(root, 'packages', 'widgets', 'dist', 'search.js'), join(dist, 'search.js'));
copyFileSync(join(here, 'public', '_headers'), join(dist, '_headers'));
cpSync(join(root, 'packages', 'runner', 'i18n'), join(dist, 'i18n'), { recursive: true }); // banner translations, loaded by runner.js when needed
cpSync(join(root, 'packages', 'factor', 'runtime'), join(dist, 'runtimes'), { recursive: true }); // reviewed trial-factoring runtime, pinned by sha256 in @pagewatt/spec
console.log('cdn dist ready');
