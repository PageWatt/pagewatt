// The only page a website can reach: the PageWatt runner embeds it as a hidden frame. It tells the runner the person's
// choice and serves shared model files. It knows no site, keeps no history and accepts no setting from the page.

import { sharedFiles } from './files.ts';
import { choiceOf, readSettings } from './settings.ts';

const settings = async () => readSettings((await chrome.storage.local.get('settings')).settings);
const tell = async () => parent.postMessage({ pagewatt: choiceOf(await settings()) }, '*');

if (parent !== window) {
  addEventListener('message', e => {
    const port = e.ports[0];
    if (e.source !== parent || e.data !== 'pagewatt:files' || !port) return;
    const files = sharedFiles();
    port.onmessage = async (m: MessageEvent<{ id: number; url: string; sha: string }>) => {
      const { id, url, sha } = m.data;
      const buf = await files.then(async f => f.get(url, sha, (await settings()).limitGB * 1e9, n => port.postMessage({ id, n }))).catch(() => null);
      port.postMessage({ id, buf }, buf ? [buf] : []);
    };
  });
  // A change in the popup reaches every open page at once (turning lending off stops them).
  chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.settings) void tell(); });
  void tell();
}
