// Collects the built browser files into dist/ for cdn.pagewatt.com.
import { copyFileSync, cpSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const here = import.meta.dirname, root = join(here, '..', '..'), dist = join(here, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);
copyFileSync(join(root, 'packages', 'runner', 'dist', 'runner.js'), join(dist, 'runner.js'));
copyFileSync(join(root, 'packages', 'runner', 'dist', 'manage.js'), join(dist, 'manage.js')); // "Manage downloads", loaded on demand
copyFileSync(join(root, 'packages', 'widgets', 'dist', 'search.js'), join(dist, 'search.js'));
copyFileSync(join(here, 'public', '_headers'), join(dist, '_headers'));
cpSync(join(root, 'packages', 'runner', 'i18n'), join(dist, 'i18n'), { recursive: true }); // banner translations, loaded by runner.js when needed
cpSync(join(root, 'packages', 'factor', 'runtime'), join(dist, 'runtimes'), { recursive: true }); // reviewed trial-factoring runtime, pinned by sha256 in @pagewatt/spec
console.log('cdn dist ready');
