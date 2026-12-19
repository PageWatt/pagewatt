// The extension's only screen: the choice, what may run, and the shared models.
import '@pagewatt/design/tokens.css';
import './popup.css';
import { sharedFiles } from './files.ts';
import { LIMITS_GB, readSettings, type Settings } from './settings.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const form = $<HTMLFormElement>('form');
const field = (n: string) => form.elements.namedItem(n) as HTMLInputElement;
const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);
const load = async () => readSettings((await chrome.storage.local.get('settings')).settings);
const save = (s: Settings) => chrome.storage.local.set({ settings: s });

function show() {
  $('lend').hidden = new FormData(form).get('mode') !== 'all';
  form.querySelector('output')!.textContent = `${field('cap').value}%`;
  $('saved').textContent = '';
}

async function showFiles() {
  const models = new Map<string, number>();
  for (const f of await (await sharedFiles()).list()) models.set(f.model, (models.get(f.model) ?? 0) + f.bytes);
  $('files').replaceChildren(...[...models].sort((a, b) => b[1] - a[1]).map(([name, bytes]) => {
    const li = document.createElement('li'), size = document.createElement('span');
    size.textContent = mb(bytes); li.append(name, size);
    return li;
  }));
  if (!models.size) $('files').append(Object.assign(document.createElement('li'), { textContent: 'No model has been downloaded.' }));
  $<HTMLButtonElement>('clear').disabled = !models.size;
}

async function main() {
  const s = await load();
  $('welcome').hidden = !location.search.includes('welcome');
  $('version').textContent = `Version ${chrome.runtime.getManifest().version}`;
  form.querySelector<HTMLInputElement>(`[value="${s.mode}"]`)!.checked = true;
  field('exchange').checked = s.exchange; field('market').checked = s.market; field('cap').value = String(s.cap);
  form.oninput = show;
  show();
  form.onsubmit = async e => {
    e.preventDefault();
    const mode = new FormData(form).get('mode') as Settings['mode'];
    await save({ ...(await load()), mode, exchange: field('exchange').checked, market: field('market').checked, cap: Number(field('cap').value) });
    $('saved').textContent = mode === 'all' ? 'Saved. It applies from the next page opened.' : 'Saved.';
  };
  const limit = $<HTMLSelectElement>('limit');
  limit.append(...LIMITS_GB.map(g => new Option(`${g} GB`, String(g), false, g === s.limitGB)));
  limit.onchange = async () => {
    const limitGB = Number(limit.value);
    await save({ ...(await load()), limitGB });
    await (await sharedFiles()).makeRoom(limitGB * 1e9);
    await showFiles();
  };
  $('clear').onclick = async () => { await (await sharedFiles()).makeRoom(0); await showFiles(); };
  await showFiles();
}
void main();
