// Private fleet and Sell capacity (SPEC §6.5): an organization's members lend their own devices.
//   /fleet          private jobs on the organization's own devices (e2e or hybrid), privacy levels, idle choice
//   /sell-capacity  the same devices, offered on the market only (capacity providers: no site, no own jobs)
// Keys are made and wrapped in this browser (@pagewatt/fleet); PageWatt stores only public and wrapped keys.

import { PRIVACY_INFO, VISIBILITY, sameResult, type JobSpec, type OutputKind, type PrivacyLevel } from '@pagewatt/spec';
import { decryptResult, deviceId, encryptText, newDataKey, unwrap, wrapFor, type DeviceKeys, type WrappedKey } from '@pagewatt/fleet/crypto';
import { contributorKey, deviceKeys, unwrapAll } from '@pagewatt/fleet/device';
import { fragmentDocs, type FragmentKey } from '@pagewatt/fragment';
import embedJob from '../../../packages/spec/examples/embed-minilm.job.json';
import sentimentJob from '../../../packages/spec/examples/sentiment-distilbert.job.json';
import translateJob from '../../../packages/spec/examples/translate-opus-en-fr.job.json';
import type { Ui } from './buy.ts';
import { ago, askName } from './computers.ts';
import { toast, type MeInfo } from './org.ts';

const TASKS: Record<string, { label: string; spec: JobSpec }> = {
  embed: { label: 'Search index (embeddings)', spec: embedJob as unknown as JobSpec },
  sentiment: { label: 'Sentiment labels', spec: sentimentJob as unknown as JobSpec },
  translate: { label: 'Draft translation, English → French', spec: translateJob as unknown as JobSpec }
};

// This device's keys and contributor key: @pagewatt/fleet/device (shared with the overnight app).

/** The organization's data keys this device can open, by version. */
async function orgKeys(ui: Ui, dev: string, keys: DeviceKeys): Promise<Map<number, CryptoKey>> {
  const r = await ui.api<{ keyVersion: number; wraps: WrappedKey[] }>('GET', `/me/fleet/devices/${dev}/keys`);
  return unwrapAll(r.wraps, keys);
}

// ---- Overnight app pairing request: /fleet?pair=<base64url JSON {publicKey, contributor, label}> ----
const OVERNIGHT = (import.meta.env.VITE_OVERNIGHT_URL as string | undefined) ?? 'https://overnight.pagewatt.com';
const b64url = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function pairRequest(): { publicKey: JsonWebKey; contributor: string; label: string } | null {
  const raw = new URLSearchParams(location.search).get('pair');
  if (!raw) return null;
  try {
    const p = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(raw.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))));
    if (typeof p?.contributor !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(p.contributor) || p.publicKey?.kty !== 'EC') return null;
    return { publicKey: p.publicKey, contributor: p.contributor, label: String(p.label ?? 'Overnight device').slice(0, 60) };
  } catch { return null; }
}

const LEVELS: PrivacyLevel[] = ['open', 'private-fleet', 'fragmented', 'encrypted'];

function levelsCard(esc: Ui['esc']) {
  return `<div class="card"><h2>Privacy levels</h2>
    <p class="small muted">Each job has one level, chosen by its author.</p>
    <table><tr><th>Level</th><th>Who runs it</th><th>What it may contain</th><th>Limits</th></tr>
    ${LEVELS.map(l => `<tr><td><b>${esc(PRIVACY_INFO[l].label)}</b></td><td class="small">${esc(PRIVACY_INFO[l].who)}</td><td class="small">${esc(PRIVACY_INFO[l].what)}</td><td class="small">${esc(PRIVACY_INFO[l].limits)}</td></tr>`).join('')}
    </table></div>`;
}

const KINDS: Record<string, string> = { desktop: 'Desktop worker', overnight: 'Overnight app', browser: 'Browser' };

/** What a device is doing. A browser that is not lending is normal: it works only when started. */
function statusOf(d: any, esc: Ui['esc']): string {
  if (d.kind !== 'desktop') return d.online ? '<span class="badge ok">lending</span>' : '<span class="muted">not lending</span>';
  if (!d.online) return `<span class="badge warn">offline</span> <span class="small muted">last seen ${esc(ago(d.seen))}</span>`;
  const [cls, word] = d.paused ? ['warn', 'paused'] : d.state === 'working' ? ['ok', 'working'] : ['ok', 'online'];
  return `<span class="badge ${cls}">${word}</span>${d.detail && !d.paused ? ` <span class="small muted">${esc(d.detail)}</span>` : ''}`;
}

export async function fleetPage(ui: Ui, me: MeInfo, mode: 'fleet' | 'provider') {
  const { app, api, esc, when } = ui;
  const f = await api('GET', '/me/fleet');
  const can = (a: string) => me.permissions.includes(a);
  const keys = await deviceKeys();
  const myId = await deviceId(keys.publicJwk);
  const mine = f.devices.find((d: any) => d.id === myId);
  const provider = mode === 'provider';
  const pair = pairRequest();
  const desktops = f.devices.filter((d: any) => d.mine && d.kind === 'desktop');

  app.innerHTML = `
    <h1>${provider ? 'Sell capacity' : 'Private fleet'}</h1>
    ${!f.enabled ? '<div class="error">The private fleet is not enabled on this platform (FLEET_SECRET is not set).</div>' : ''}
    <p class="muted">${provider
      ? 'Devices can be offered on the market without a website or jobs of your own. They process only open jobs (public content) at your reserve price or above. Buyers pay your organization directly (see Billing).'
      : "Members of your organization lend their devices to its private jobs. This work is not sent to anonymous visitors or other organizations, and is free of charge."}</p>
    ${pair ? `<div class="card notice"><h2>Sign in the overnight app</h2>
      <p>The overnight app on <b>${esc(pair.label)}</b> asks to join ${esc(me.org.name)}'s private fleet as your device.
      It made its own key pair; only its public key comes here. An admin approves it like any other device.</p>
      <p><button class="primary" id="pair-yes">Enroll and sign it in</button> <button id="pair-no">Cancel</button></p><div id="pair-msg"></div></div>` : ''}
    ${f.rotationDue ? `<div class="notice">A device was removed. Rotate the key to prevent it from reading new work. ${can('fleet.admin') && mine?.approved ? '<button id="rotate" class="primary">Rotate the key now</button>' : 'An admin with an approved device must do it.'}</div>` : ''}
    <div class="card">
      <h2>Devices</h2>
      <p class="small muted">${f.online} online now · ${f.doneLastHour} private tasks done in the last hour · key version ${f.keyVersion || '—'}</p>
      <div class="table-wrap"><table><tr><th>Device</th><th>Type</th><th>Status</th><th>Private key</th><th>Added</th><th></th></tr>
      ${f.devices.map((d: any) => `<tr><td><b>${esc(d.label)}</b>${d.id === myId ? ' <span class="badge">this browser</span>' : ''}${d.mine ? '' : ' <span class="small muted">(another member)</span>'}</td>
        <td>${KINDS[d.kind] ?? KINDS.browser}</td><td>${statusOf(d, esc)}</td>
        <td>${d.approved ? '<span class="badge ok">approved</span>' : '<span class="badge warn">pending</span>'}</td><td title="${esc(when(d.created))}">${new Date(d.created).toLocaleDateString()}</td>
        <td><div class="device-actions">${!d.approved && can('fleet.admin') && mine?.approved ? `<button data-approve="${esc(d.id)}">Approve</button>` : ''}
          ${d.kind === 'desktop' ? `<a class="small" href="/computers#${esc(d.id)}" data-nav>Settings</a>` : ''}${d.mine || can('fleet.admin') ? `<button data-rename="${esc(d.id)}">Rename…</button><button data-remove="${esc(d.id)}">Remove</button>` : ''}</div></td></tr>`).join('') || '<tr><td colspan="6" class="muted">No devices yet.</td></tr>'}
      </table></div>
      <p class="small muted">The desktop worker and a browser are separate entries, even on the same computer. The desktop worker runs in the background. A browser works only while its page is open and lending was started there.</p>
      <p class="small muted">Approving wraps the organization's key for that device, in your browser. The key is not visible to PageWatt.</p>
    </div>
    <div class="card">
      <h2>This browser</h2>
      ${mine ? `<p><b>${esc(mine.label)}</b> ${mine.approved ? '<span class="badge ok">approved</span>' : provider ? '' : !f.keyVersion && can('fleet.admin')
          ? '<span class="badge warn">no organization key yet</span></p><p class="small">Your organization does not have a private-fleet key yet. It is created in this browser, and only wrapped copies are sent to other devices. <button id="makekey" class="primary">Create the organization key</button>'
          : '<span class="badge warn">waiting for an admin to approve it</span></p><p class="small muted">An admin approves it under Devices above, from a device that already holds the organization key.'}</p>
        ${mine.approved && !provider ? '<p class="small muted">This browser is already enrolled. It holds the key used to create private jobs and to read their results.</p>' : ''}
        ${desktops.length ? `<div class="notice">${esc(desktops.map((d: any) => d.label).join(', '))} already ${desktops.length === 1 ? 'runs' : 'run'} the desktop worker. On such a computer, nothing needs to be started here.</div>` : ''}
        <details class="lend-tab"${desktops.length ? '' : ' open'}><summary>Lend from this browser tab${desktops.length ? ' (optional)' : ''}</summary>
        <p class="small muted">${provider || f.idle === 'sell' ? `It runs ${provider ? '' : "your organization's private jobs, then "}public-content market jobs when you start it.` : 'It runs your organization\'s private jobs when you start it, with a visible meter and a usage limit. It stops when the tab is hidden.'}</p>
        <label class="small"><input type="checkbox" id="consent"> I agree to lend this computer's GPU (capped, stops when this tab is hidden) to ${provider ? 'paying buyers\' public-content jobs' : `my organization's private jobs${f.idle === 'sell' ? " and to buyers' public-content jobs" : ''}`}.</label>
        <p><button class="primary" id="start" ${mine.approved || provider ? '' : 'disabled'}>Start lending in this tab</button>
          <label class="small"><input type="checkbox" id="overnight"> Overnight: only while charging, keep the screen on</label></p>
        <div id="meter" class="small"></div></details>`
      : `<p class="small muted">${desktops.length ? `${esc(desktops.map((d: any) => d.label).join(', '))} already ${desktops.length === 1 ? 'runs' : 'run'} the desktop worker and ${desktops.length === 1 ? 'does' : 'do'} not need this step. ` : ''}Enrolling this browser allows it to ${provider ? 'lend while a tab is open' : 'create private jobs, read their results, and lend while a tab is open'}. A key pair is created, and the private key remains in this browser.</p>
        <form id="enroll"><input name="label" placeholder="Name, e.g. Chrome on my laptop" required maxlength="60"> <button class="primary">Enroll this browser</button></form>`}
      <div id="dev-msg"></div>
      <p class="small muted">AI models and job data stored in this browser for the dashboard. <button id="manage">Manage downloads</button></p>
    </div>
    <div class="card">
      <h2>${provider ? 'Selling' : 'When there is no private work'}</h2>
      <p class="small muted">${provider ? 'Devices receive only open market work, which consists of public content.'
        : 'By default, devices remain idle. Their idle time can also be sold on the market. Private inputs are cleared before a device processes open work.'}</p>
      ${can('fleet.admin') ? `<form id="idle">
        ${provider ? '' : `<label><input type="radio" name="idle" value="idle" ${f.idle === 'idle' ? 'checked' : ''}> Stay idle</label><br>`}
        <label><input type="radio" name="idle" value="sell" ${f.idle === 'sell' ? 'checked' : ''}> Sell on the market at <input name="usd" type="number" step="0.001" min="0.001" max="100" value="${f.sell?.usdPerHour ?? 0.10}" style="width:6em"> USD per reference hour${f.sell?.auto ? ' or more' : ''}</label><br>
        <label class="small" style="margin-left:24px"><input type="checkbox" name="auto" ${f.sell?.auto ? 'checked' : ''}> Automatic price: follow the market between this price and <input name="max" type="number" step="0.001" min="0.001" max="100" value="${f.sell?.maxUsdPerHour ?? ''}" placeholder="no maximum" style="width:7em"> USD${f.sell?.auto && f.sell.askUsdPerHour !== null ? ` (asking $${Number(f.sell.askUsdPerHour).toFixed(3)} now)` : ''}</label><br>
        ${provider ? `<label><input type="radio" name="idle" value="idle" ${f.idle !== 'sell' ? 'checked' : ''}> Not selling</label><br>` : ''}
        <button>Save</button> <a href="/billing" data-nav class="small">Payment details and earnings in Billing</a></form>` : `<p>Now: <b>${esc(f.idle)}</b></p>`}
      <div id="idle-msg"></div>
    </div>
    ${provider ? '' : `<div class="card">
      <h2>Private jobs</h2>
      ${can('fleet.jobs') ? `<form id="job">
        <p><label>Task <select name="task">${Object.entries(TASKS).map(([k, t]) => `<option value="${k}">${esc(t.label)}</option>`).join('')}</select></label>
        <label>Level <select name="level">
          <option value="e2e">Private fleet: encrypted through PageWatt (inputs typed or uploaded here)</option>
          <option value="hybrid">Private fleet: inside your network (URLs fetched by your devices)</option>
          <option value="fragmented">Fragmented: pseudonymized fragments, any visitor (pick a site)</option>
        </select></label></p>
        <p class="small muted" id="level-help"></p>
        <textarea name="inputs" rows="6" style="width:100%" placeholder="One document per paragraph (blank line between). Hybrid: one URL per line."></textarea>
        <p><input type="file" name="files" multiple accept=".txt,.md"> <span class="small muted">text files, read and encrypted in this browser</span></p>
        <p class="e2e-only"><label class="small"><input type="checkbox" name="dupcheck"> Duplicate check: run 1 task in 10 on two different devices, and compare the results here after decrypting (needs at least two active devices)</label></p>
        <p class="hybrid-only" hidden><input name="results" placeholder="https://intranet.example/pagewatt/results" style="width:60%"> <span class="small muted">your endpoint where devices post results</span></p>
        <p class="frag-only" hidden><select name="site">${me.sites.filter((s: any) => s.verified && !s.shared).map((s: any) => `<option value="${esc(s.id)}">${esc(s.domain)}</option>`).join('')}</select>
          <input name="entities" placeholder="Names to hide, comma-separated (clients, people, projects)" style="width:50%"></p>
        <button class="primary">Create job</button></form><div id="job-msg"></div>` : ''}
      <table><tr><th>Job</th><th>State</th><th>Done</th><th></th></tr>
        ${f.jobs.map((j: any) => `<tr><td>${esc(j.name)}</td><td>${esc(j.state)}</td><td>${j.done} / ${j.tasks}</td><td><button data-results="${esc(j.id)}">Results</button> <button data-dups="${esc(j.id)}">Check duplicates</button></td></tr>`).join('') || '<tr><td colspan="4" class="muted">No private jobs yet.</td></tr>'}
      </table><pre id="results" class="small" hidden></pre>
    </div>
    ${levelsCard(esc)}`}`;

  const msg = (id: string) => (e: unknown) => { const el = document.getElementById(id); if (el) el.innerHTML = `<div class="error">${esc((e as Error).message)}</div>`; };

  // ---- Pairing the overnight app (its own origin, its own keys): enroll its public key, hand it a refresh secret ----
  document.getElementById('pair-no')?.addEventListener('click', () => ui.go(location.pathname));
  document.getElementById('pair-yes')?.addEventListener('click', async () => {
    if (!pair) return;
    try {
      const id = await deviceId(pair.publicKey);
      if (!f.devices.some((d: any) => d.id === id)) await api('POST', '/me/fleet/devices', { label: pair.label, publicKey: pair.publicKey, contributor: pair.contributor });
      const s = await api<{ secret: string; device: string; org: string }>('POST', `/me/fleet/devices/${id}/secret`);
      const back = b64url(JSON.stringify({ device: s.device, secret: s.secret, org: me.org.name }));
      location.href = `${OVERNIGHT}/#paired=${back}`;
    } catch (e) { msg('pair-msg')(e); }
  });

  document.getElementById('enroll')?.addEventListener('submit', async ev => {
    ev.preventDefault();
    const label = ((ev.target as HTMLFormElement).elements.namedItem('label') as HTMLInputElement).value;
    try {
      // The first device of an organization, enrolled by an admin, makes the organization's key here.
      let wrapped: WrappedKey | undefined;
      if (!f.keyVersion && can('fleet.admin') && !provider) wrapped = await wrapFor(await newDataKey(), keys.publicJwk, 1);
      await api('POST', '/me/fleet/devices', { label, publicKey: keys.publicJwk, contributor: contributorKey(), wrapped });
      ui.go(location.pathname);
    } catch (e) { msg('dev-msg')(e); }
  });

  // A device enrolled from "Sell capacity" (no key needed there) becomes the first key holder here.
  document.getElementById('makekey')?.addEventListener('click', async () => {
    try {
      const wrapped = await wrapFor(await newDataKey(), keys.publicJwk, 1);
      await api('POST', '/me/fleet/devices', { label: mine!.label, publicKey: keys.publicJwk, contributor: contributorKey(), wrapped });
      ui.go(location.pathname);
    } catch (e) { msg('dev-msg')(e); }
  });

  app.querySelectorAll<HTMLButtonElement>('[data-approve]').forEach(b => b.onclick = async () => {
    try {
      const d = f.devices.find((x: any) => x.id === b.dataset.approve);
      const mineKeys = await orgKeys(ui, myId, keys);
      const wraps = await Promise.all([...mineKeys].map(([v, k]) => wrapFor(k, d.publicKey, v)));
      await api('POST', `/me/fleet/devices/${d.id}/keys`, { wraps });
      ui.go(location.pathname);
    } catch (e) { msg('dev-msg')(e); }
  });
  app.querySelectorAll<HTMLButtonElement>('[data-rename]').forEach(b => b.onclick = async () => {
    const d = f.devices.find((x: any) => x.id === b.dataset.rename);
    const label = await askName(d.label, 'Shown to the members of your organization.', esc);
    if (!label) return;
    try { await api('PUT', `/me/fleet/devices/${d.id}`, { label }); toast(`Renamed to ${label}.`); ui.go(location.pathname); } catch (e) { toast((e as Error).message, 'error'); }
  });
  app.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach(b => b.onclick = async () => {
    if (!confirm(b.dataset.remove === myId ? 'Remove this browser? It can then no longer create private jobs or read their results until it is enrolled and approved again. The key should then be rotated.' : 'Remove this device? It receives no further work. The key should then be rotated.')) return;
    try { await api('DELETE', `/me/fleet/devices/${b.dataset.remove}`); ui.go(location.pathname); } catch (e) { msg('dev-msg')(e); }
  });
  document.getElementById('rotate')?.addEventListener('click', async () => {
    try {
      const v = f.keyVersion + 1, k = await newDataKey();
      const wraps = await Promise.all(f.devices.map(async (d: any) => ({ device: d.id, ...(await wrapFor(k, d.publicKey, v)) })));
      await api('POST', '/me/fleet/rotate', { version: v, wraps });
      ui.go(location.pathname);
    } catch (e) { msg('dev-msg')(e); }
  });
  document.getElementById('idle')?.addEventListener('submit', async ev => {
    ev.preventDefault();
    const fd = new FormData(ev.target as HTMLFormElement);
    try { await api('PUT', '/me/fleet/settings', { idle: fd.get('idle'), usdPerHour: Number(fd.get('usd')), auto: fd.get('auto') === 'on', maxUsdPerHour: fd.get('auto') === 'on' && fd.get('max') ? Number(fd.get('max')) : null }); ui.go(location.pathname); } catch (e) { msg('idle-msg')(e); }
  });

  // ---- Device storage: the same "Manage downloads" panel as on every site where the runner runs ----
  const manage = () => import('@pagewatt/runner/manage');
  document.getElementById('manage')?.addEventListener('click', () => void manage().then(m => m.openManager({ own: { webllm: true } })));

  // ---- Lending this device: the runner with fleet hooks, loaded only here ----
  document.getElementById('start')?.addEventListener('click', async () => {
    if (!(document.getElementById('consent') as HTMLInputElement).checked) return msg('dev-msg')(new Error('Tick the box to agree first.'));
    try {
      const [{ Runner }, { fleetHooks }] = await Promise.all([import('@pagewatt/runner'), import('@pagewatt/fleet')]);
      const k = mine?.approved ? await orgKeys(ui, myId, keys) : new Map<number, CryptoKey>();
      let token = { token: '', expires: 0 };
      const fresh = async () => {
        if (token.expires - Date.now() < 60_000) token = await api('POST', '/me/fleet/token', { device: myId, contributor: contributorKey() });
        return token.token;
      };
      const overnight = (document.getElementById('overnight') as HTMLInputElement).checked;
      let charging = true;
      const nav = navigator as Navigator & { getBattery?: () => Promise<{ charging: boolean; addEventListener: (e: string, f: () => void) => void }> };
      const runner: InstanceType<typeof Runner> = new Runner({
        site: 'fleet', api: import.meta.env.VITE_PAGEWATT_API ?? 'https://api.pagewatt.com',
        doneLabel: provider ? 'for buyers' : 'for your organization', countVisit: false,
        gate: () => overnight && !charging ? 'Waiting for the charger' : null,
        fleet: fleetHooks({ token: fresh, keys: k, version: Math.max(0, ...k.keys()) }),
        manage
      });
      if (overnight && nav.getBattery) {
        const b = await nav.getBattery(); charging = b.charging;
        b.addEventListener('chargingchange', () => { charging = b.charging; runner.recheck(); });
        await (navigator as any).wakeLock?.request('screen').catch(() => null);
      }
      await runner.start(provider || f.idle === 'sell' ? ['own', 'market'] : ['own']);
    } catch (e) { msg('dev-msg')(e); }
  });

  // ---- Creating private and fragmented jobs ----
  const form = document.getElementById('job') as HTMLFormElement | null;
  const help: Record<string, string> = {
    e2e: 'Encrypted in this browser with your organization\'s key. PageWatt stores and relays only ciphertext; enrolled members\' devices decrypt it. Members can read what their device processes.',
    hybrid: 'Tasks carry only your URLs. Devices fetch them with their own credentials inside your network and post results to your endpoint. PageWatt receives only task ids and their completion.',
    fragmented: `${PRIVACY_INFO.fragmented.limits} The mapping that restores names stays in this browser (download it).`
  };
  const level = () => (form?.elements.namedItem('level') as HTMLSelectElement).value;
  const sync = () => {
    if (!form) return;
    document.getElementById('level-help')!.textContent = help[level()] ?? '';
    form.querySelectorAll<HTMLElement>('.hybrid-only').forEach(e => (e.hidden = level() !== 'hybrid'));
    form.querySelectorAll<HTMLElement>('.frag-only').forEach(e => (e.hidden = level() !== 'fragmented'));
    form.querySelectorAll<HTMLElement>('.e2e-only').forEach(e => (e.hidden = level() !== 'e2e'));
  };
  (form?.elements.namedItem('level') as HTMLSelectElement | null)?.addEventListener('change', sync);
  sync();
  form?.addEventListener('submit', async ev => {
    ev.preventDefault();
    const fd = new FormData(form);
    const base = TASKS[String(fd.get('task'))]!.spec;
    const text = String(fd.get('inputs') ?? '');
    const files = (form.elements.namedItem('files') as HTMLInputElement).files;
    const docs = text.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
    for (const file of files ?? []) docs.push(await file.text());
    try {
      const name = `private-${Date.now().toString(36)}`;
      if (level() === 'fragmented') {
        const entities = String(fd.get('entities') ?? '').split(',').map(s => s.trim()).filter(Boolean);
        const { inputs, key } = fragmentDocs(docs.map((t, i) => ({ id: String(i), text: t })), { maxChars: 400, entities });
        const spec = { ...base, name, privacy: 'fragmented', visibility: VISIBILITY.fragmented, source: { type: 'upload', object: 'fragments' }, fragment: { format: 'pagewatt/pseudo@1', max_chars: 400 } };
        const r = await api<{ id: string }>('POST', `/sites/${fd.get('site')}/jobs`, { spec, inputs });
        saveFragmentKey(r.id, key);
        document.getElementById('job-msg')!.innerHTML = `<div class="notice">Job created on your site. Its restore key stays in this browser (<a href="#" id="dl-key">download it</a>).</div>`;
        document.getElementById('dl-key')!.onclick = e => { e.preventDefault(); download(`pagewatt-restore-${r.id}.json`, JSON.stringify(key)); };
        return;
      }
      const spec = { ...base, name, privacy: 'private-fleet', visibility: VISIBILITY['private-fleet'], modes: ['own'], source: { type: 'upload', object: 'private' },
        fleet: level() === 'hybrid' ? { data: 'hybrid', results_url: String(fd.get('results')) } : { data: 'e2e', ...(fd.get('dupcheck') ? { duplicate_check: 0.1 } : {}) } };
      let inputs: Array<{ ref: string; input: string }>;
      if (level() === 'hybrid') inputs = text.split(/\s+/).filter(Boolean).map((u, i) => ({ ref: `u${i}`, input: u }));
      else {
        if (!mine?.approved) throw new Error('Enroll and approve this browser first: it encrypts with your organization\'s key.');
        const k = await orgKeys(ui, myId, keys), v = Math.max(...k.keys());
        inputs = await Promise.all(docs.map(async (d, i) => ({ ref: `d${i}`, input: await encryptText(k.get(v)!, v, d) })));
      }
      await api('POST', '/me/fleet/jobs', { spec, inputs });
      ui.go(location.pathname);
    } catch (e) { msg('job-msg')(e); }
  });
  app.querySelectorAll<HTMLButtonElement>('[data-dups]').forEach(b => b.onclick = async () => {
    const pre = document.getElementById('results')!;
    try {
      const r = await api<{ duplicates: Array<{ ref: string | null; outputs: Array<{ enc?: string }> }> }>('GET', `/me/fleet/jobs/${b.dataset.dups}/duplicates`);
      if (!r.duplicates.length) { pre.hidden = false; pre.textContent = 'No doubled tasks finished yet (the job needs fleet.duplicate_check and two devices).'; return; }
      const k = mine?.approved ? await orgKeys(ui, myId, keys) : new Map();
      const open = await Promise.all(r.duplicates.map(async d => ({ ref: d.ref, outputs: await Promise.all(d.outputs.map(o => o?.enc ? decryptResult(k, o as Parameters<typeof decryptResult>[1]) : Promise.resolve(o))) })));
      const c = compareDuplicates(open);
      pre.hidden = false;
      pre.textContent = `Duplicate check, decrypted in this browser: ${c.agree} of ${c.checked} doubled tasks agree.` +
        (c.differ.length ? `\nDisagreeing tasks (look at the devices that ran them): ${c.differ.slice(0, 50).join(', ')}` : '');
    } catch (e) { msg('job-msg')(e); }
  });
  app.querySelectorAll<HTMLButtonElement>('[data-results]').forEach(b => b.onclick = async () => {
    const pre = document.getElementById('results')!;
    try {
      const r = await api('GET', `/me/fleet/jobs/${b.dataset.results}/results`);
      const k = mine?.approved ? await orgKeys(ui, myId, keys) : new Map();
      const read = await Promise.all(r.results.map(async (x: any) => ({ ref: x.ref, output: x.output?.enc ? await decryptResult(k, x.output).catch(() => '(this device cannot open this key version)') : x.output })));
      pre.hidden = false;
      pre.textContent = JSON.stringify(read, null, 1).slice(0, 20000);
    } catch (e) { msg('job-msg')(e); }
  });
}

/** Duplicate check: decrypt both results of each doubled task here, compare them, show agreement. */
function compareDuplicates(pairs: Array<{ ref: string | null; outputs: unknown[] }>): { checked: number; agree: number; differ: string[] } {
  const kindOf = (x: unknown): OutputKind => typeof x === 'string' ? 'text' : Array.isArray(x) && x.flat(3).every(n => typeof n === 'number') ? 'embedding' : 'json';
  let agree = 0;
  const differ: string[] = [];
  const both = pairs.filter(p => p.outputs.length === 2);
  for (const p of both) {
    if (sameResult(kindOf(p.outputs[0]), p.outputs[0], p.outputs[1])) agree++; else differ.push(p.ref ?? '?');
  }
  return { checked: both.length, agree, differ };
}

function saveFragmentKey(job: string, key: FragmentKey) { try { localStorage.setItem(`pagewatt:restore:${job}`, JSON.stringify(key)); } catch { /* full: the download is the copy */ } }
function download(name: string, text: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
