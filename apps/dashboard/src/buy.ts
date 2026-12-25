// Buyer console (SPEC §8.1) and the public market page.
// Orders are signed in the browser with the buyer's private key file; the key never leaves the browser.

import { auctionStrip, bookChart, liveStatus, marketCharts, priceMove } from '@pagewatt/design/market-charts';
import { toast } from './org.ts';
import { pagedTable } from './table.ts';
import { term } from './glossary.ts';
import { composerHtml, wireComposer, type Composer } from './prompt.ts';
import { pickerHtml, wirePicker } from './model-picker.ts';
import { keyId, newBuyerKey, signOrder, type BuyOrder, type OrderInput, type Resolved } from '@pagewatt/spec';

export interface Ui {
  app: HTMLElement;
  api: <T = any>(method: string, path: string, body?: unknown) => Promise<T>;
  esc: (s: unknown) => string;
  when: (d: number | null | undefined) => string;
  go: (path: string) => void;
}

const usd = (n: number | null | undefined, digits = 2) => n === null || n === undefined ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, 6) })}`;
const STATE: Record<string, [string, string]> = {
  review: ['warn', 'waiting for review'], live: ['ok', 'live'], rejected: ['', 'rejected'], cancelled: ['', 'cancelled'], killed: ['', 'stopped by PageWatt']
};
const badge = (s: string) => `<span class="badge ${STATE[s]?.[0] ?? ''}">${STATE[s]?.[1] ?? s}</span>`;
const BID: Record<string, string> = { open: 'in the market', done: 'all work done', spent: 'budget used up', expired: 'deadline passed', cancelled: 'cancelled' };

// ---- Buy compute ----

export async function buyPage(ui: Ui) {
  const { app, api, esc, when } = ui;
  const me = await api('GET', '/me/buyer');
  if (!me.buyer) {
    app.innerHTML = `
      <h1>Buy compute</h1>
      <div class="card">
        <p>Run AI jobs on <b>public content</b> (embeddings, transcription…) with the idle capacity of readers on sites that sell it.
        You bid a price; a batch auction every 10 seconds decides who works for whom. You pay only for accepted work, and every hour of it
        comes with a receipt signed by PageWatt.</p>
        <div class="notice small"><b>Payment.</b> Accepted work is paid directly to the sites that processed it. PageWatt calculates the amounts and takes no fee.
        The amounts owed and the payment details of each site are listed in <a href="/billing" data-nav>Billing</a>.</div>
        <p class="small muted">Rules: inputs must come from public pages anyone can open without logging in. No personal data. A new buyer's
        first orders are checked by a person before they run.</p>
        <form class="row" id="become"><input type="text" name="name" placeholder="Your name or organization" required maxlength="80"><button class="primary">Become a buyer</button></form>
        <div id="msg"></div>
      </div>`;
    const f = document.getElementById('become') as HTMLFormElement;
    f.onsubmit = async e => {
      e.preventDefault();
      try { await api('POST', '/me/buyer', { name: (f.elements.namedItem('name') as HTMLInputElement).value }); void buyPage(ui); }
      catch (err) { document.getElementById('msg')!.innerHTML = `<div class="error">${esc((err as Error).message)}</div>`; }
    };
    return;
  }
  const keys = (me.keys as any[]).filter(k => !k.revoked);
  const presets = (await api('GET', '/buy/presets')).presets as any[];
  app.innerHTML = `
    <h1>Buy compute <span class="badge ${me.buyer.state === 'trusted' ? 'ok' : 'warn'}">${me.buyer.state === 'trusted' ? 'Trusted buyer' : me.buyer.state === 'blocked' ? 'Blocked' : 'New buyer'}</span></h1>
    ${me.buyer.state === 'trusted' || me.buyer.state === 'blocked' ? '' : `<p class="muted small">The orders of a new buyer are reviewed by a person, who checks that the input is public and contains no personal data. Nothing is spent during the review. Once your account is marked as trusted, orders start immediately.</p>`}
    <ol class="steps">
      <li class="${keys.length ? 'done' : 'now'}"><b>1. Create a signing key</b><span>A small file saved on your computer, used to sign your orders.</span></li>
      <li class="${keys.length ? 'now' : ''}"><b>2. Place an order</b><span>Pick a task, upload public inputs, set a max price and a budget.</span></li>
      <li><b>3. Watch it run</b><span>Readers' browsers process the order. Only accepted results are counted, and receipts are signed.</span></li>
    </ol>
    ${me.payProblem && me.buyer.state !== 'blocked' ? `<div class="notice"><b>Orders cannot be placed yet.</b> ${esc(me.payProblem)} <a href="/billing" data-nav>Open Billing</a></div>` : ''}
    <div class="notice small">Accepted work is paid directly to the sites that processed it, from <a href="/billing" data-nav>Billing</a>.
      ${me.limits.maxOpenUsd ? `Until your account is trusted, open orders may total ${usd(me.limits.maxOpenUsd, 0)} (now ${usd(me.limits.openBudgetUsd)}).` : ''}</div>
    <div class="card">
      <h2>Orders</h2>
      ${(me.orders as any[]).length ? `<table><tr><th>Order</th><th>State</th><th>Progress</th><th>Spent</th><th></th></tr>
        ${(me.orders as any[]).map(o => {
          const st = o.job.status, pct = st?.tasks ? Math.round(100 * st.done / st.tasks) : 0;
          return `<tr><td><b>${esc(o.name)}</b><div class="small muted">${o.inputs.toLocaleString('en-US')} inputs · ${when(o.created)}</div></td>
            <td>${badge(o.state)}${o.bid ? `<div class="small muted">${esc(BID[o.bid.state] ?? o.bid.state)}</div>` : ''}</td>
            <td><div class="bar"><i style="width:${pct}%"></i></div><div class="small muted">${st ? `${st.done} of ${st.tasks}` : '—'}</div></td>
            <td>${usd(o.bid?.spentUsd ?? 0, 4)}<div class="small muted">of ${usd(o.budgetUsd)}</div></td>
            <td><a href="/buy/orders/${esc(o.id)}" data-nav>Open</a></td></tr>`;
        }).join('')}</table>` : '<p class="muted">No orders yet.</p>'}
    </div>
    ${keys.length ? newOrderCard(esc, presets) : ''}
    <div class="card">
      <h2>Signing keys</h2>
      <p class="small muted">Every order is signed with your own key, so no one (not even PageWatt) can place an order in your name.
      The private key stays on your computer; PageWatt keeps only the public half.</p>
      ${keys.length ? `<table><tr><th>Label</th><th>Key id</th><th>Added</th><th></th></tr>
        ${keys.map(k => `<tr><td>${esc(k.label)}</td><td><code>${esc(k.kid)}</code></td><td>${when(k.created)}</td><td><button class="danger" data-revoke="${esc(k.kid)}">Revoke</button></td></tr>`).join('')}</table>` : ''}
      <form class="row" id="gen"><input type="text" name="label" placeholder="Label, e.g. laptop" maxlength="60"><button class="primary">Create a key</button></form>
      <details><summary class="small">Register a key you made yourself</summary>
        <form class="row" id="add-key"><input type="text" name="x" placeholder='Public key "x" (43 characters, base64url)' required><input type="text" name="label" placeholder="Label" maxlength="60"><button>Register</button></form>
      </details>
      <div id="key-msg"></div>
    </div>
    <div class="card">
      <h2>From a script</h2>
      <p class="small muted">Sign the exact JSON text of an order with your key (Ed25519) and send
      <code>POST https://api.pagewatt.com/v1/buy/orders</code> with <code>{"order": "&lt;that text&gt;", "signature": "&lt;base64url&gt;"}</code>.
      The repository's <code>apps/platform/scripts/buy.ts</code> does it: <code>node buy.ts order my-order.json my-key.json</code>.
      Follow an order at <code>GET /v1/buy/orders/&lt;id&gt;</code>.</p>
    </div>`;

  const msg = (html: string) => { document.getElementById('key-msg')!.innerHTML = html; };
  const gen = document.getElementById('gen') as HTMLFormElement;
  gen.onsubmit = async e => {
    e.preventDefault();
    try {
      const { privateJwk, publicJwk } = await newBuyerKey();
      const label = (gen.elements.namedItem('label') as HTMLInputElement).value || 'key';
      const { kid } = await api('POST', '/me/buyer/keys', { x: publicJwk.x, label });
      const file = new Blob([JSON.stringify({ kid, label, note: 'PageWatt buyer signing key. Keep it secret: it places orders in your name.', privateJwk }, null, 2)], { type: 'application/json' });
      const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: `pagewatt-buyer-key-${kid}.json` });
      a.click();
      await buyPage(ui);
      msg(`<div class="notice">Key <code>${esc(kid)}</code> created. The private key was downloaded as <code>pagewatt-buyer-key-${esc(kid)}.json</code>. Keep it safe, as PageWatt does not have a copy.</div>`);
    } catch (err) { msg(`<div class="error">${esc((err as Error).message.includes('Ed25519') ? 'This browser cannot make Ed25519 keys: use a recent Chrome, Edge, Firefox or Safari.' : (err as Error).message)}</div>`); }
  };
  const add = document.getElementById('add-key') as HTMLFormElement;
  add.onsubmit = async e => {
    e.preventDefault();
    try { await api('POST', '/me/buyer/keys', { x: (add.elements.namedItem('x') as HTMLInputElement).value.trim(), label: (add.elements.namedItem('label') as HTMLInputElement).value }); void buyPage(ui); }
    catch (err) { msg(`<div class="error">${esc((err as Error).message)}</div>`); }
  };
  app.querySelectorAll<HTMLButtonElement>('[data-revoke]').forEach(b => b.onclick = async () => {
    if (!confirm('Revoke this key? Orders signed with it can no longer be sent.')) return;
    await api('DELETE', `/me/buyer/keys/${b.dataset.revoke}`); void buyPage(ui);
  });
  if (keys.length) wireNewOrder(ui, presets);
}

function newOrderCard(esc: Ui['esc'], presets: any[]) {
  return `
    <div class="card">
      <h2>New order</h2>
      <form id="order">
        <div class="row"><label>Job <select name="preset">${presets.map(p => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('')}</select></label>
          <input type="text" name="name" placeholder="Name, e.g. dickens-index" pattern="[a-z0-9][a-z0-9-]{0,62}" title="lowercase letters, digits and dashes" required class="w-name"></div>
        <details id="buy-prompt"><summary><b>Prompt jobs</b>: write your own instruction (choose a "Prompt:" job above)</summary>
          ${composerHtml(esc, 'buy-composer', { canSave: true, market: true })}</details>
        <details id="buy-model"><summary><b>Use another model</b>: any Hugging Face model for this job's task <span class="small muted" id="buy-model-picked">(the preset's model)</span></summary>
          <p class="small muted">The market prices work in reference seconds, so a model needs a speed: measured on the bench, or estimated
          from its first ${'20'} completed tasks on own traffic or a private fleet. Until then the order is refused with that reason.</p>
          ${pickerHtml('buy-models')}</details>
        <p class="small muted">Inputs: a JSON array or one JSON object per line, each <code>{"ref": "https://the-public-page", "input": "its text"}</code>
        (for audio, <code>input</code> is the public URL of the file). The sites they come from are listed in the order automatically.</p>
        <input type="file" name="file" accept=".json,.jsonl,.txt,application/json">
        <textarea name="inputs" rows="4" class="mono" style="margin-top:6px" placeholder='{"ref": "https://www.gutenberg.org/ebooks/98", "input": "It was the best of times…"}'></textarea>
        <div class="row">
          <label>Max price <input type="number" name="price" step="any" min="0" required class="w-price"> <span class="small muted" id="unit"></span> ${term('market-unit', 'units?')}</label>
          <label title="With a minimum, the bid starts there and rises toward the max price only while it misses work, then falls back while it gets all it wants.">Min price (automatic, optional) <input type="number" name="minprice" step="any" min="0" class="w-price"></label>
          <label>Budget $ <input type="number" name="budget" step="any" min="0" required class="w-budget"></label>
          <label>Deadline <input type="date" name="deadline"></label>
        </div>
        <label class="small"><input type="checkbox" name="computers"> Computers only: phones and tablets do not take this order's tasks (they lend at most 10% of their GPU and stop on low battery).</label>
        <div class="row"><label>Your signing key file <input type="file" name="key" accept=".json,application/json" required></label></div>
        <p class="small muted">The <code>pagewatt-buyer-key-….json</code> file your browser saved when you clicked <b>Create a key</b> (see Signing keys below). The order is signed in your browser, and the file is not uploaded.</p>
        <button class="primary">Sign and send</button>
      </form>
      <div id="order-msg"></div>
    </div>`;
}

/** The order's job: a preset as is, or the prompt composer's job (validated here, and again by the platform). */
function promptJob(composer: Composer | null, prompt: boolean, preset: any, name: string, origins: string[]) {
  const source = { type: 'urls' as const, urls: origins };
  if (!prompt) return { ...preset, name, source };
  if (!composer) throw new Error('The prompt editor is still loading.');
  const { spec, errors } = composer.spec(source);
  if (errors.length) throw new Error(errors.join('; '));
  return { ...spec, name, modes: preset.modes };
}

function parseInputs(text: string): OrderInput[] {
  const t = text.trim();
  if (!t) return [];
  const rows: unknown[] = t.startsWith('[') ? JSON.parse(t) : t.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l));
  return rows.map((r, i) => {
    const x = r as Record<string, unknown>;
    if (typeof x?.ref !== 'string' || typeof x?.input !== 'string') throw new Error(`Input ${i + 1}: needs "ref" and "input"`);
    return { ref: x.ref, input: x.input, ...(typeof x.title === 'string' ? { title: x.title } : {}) };
  });
}

function wireNewOrder(ui: Ui, presets: any[]) {
  const { api, esc, go } = ui;
  const f = document.getElementById('order') as HTMLFormElement;
  const el = <T extends Element = HTMLInputElement>(n: string) => f.elements.namedItem(n) as unknown as T;
  const showUnit = () => {
    const p = presets.find(x => x.id === el<HTMLSelectElement>('preset').value);
    document.getElementById('unit')!.textContent = `USD per ${p.unit}${p.lastUsdPerUnit !== null ? ` (last price ${usd(p.lastUsdPerUnit, 4)})` : ''}`;
  };
  let composer: Composer | null = null;
  const isPrompt = () => el<HTMLSelectElement>('preset').value.startsWith('prompt-');
  const promptBox = document.getElementById('buy-prompt') as HTMLDetailsElement;
  const openPrompt = async () => {
    promptBox.style.display = isPrompt() ? '' : 'none';
    if (isPrompt()) { promptBox.open = true; composer ??= await wireComposer(ui, 'buy-composer', { market: true }).catch(() => null); }
  };
  // Another model for a preset's task (not for prompt jobs: their composer has its own picker).
  let model: Resolved | null = null;
  let wiredFor = '';
  const modelBox = document.getElementById('buy-model') as HTMLDetailsElement;
  const setupModel = () => {
    modelBox.style.display = isPrompt() ? 'none' : '';
    const p = presets.find(x => x.id === el<HTMLSelectElement>('preset').value);
    if (isPrompt() || wiredFor === p.id) return;
    model = null; wiredFor = p.id;
    document.getElementById('buy-model-picked')!.textContent = '(the preset\'s model)';
    modelBox.innerHTML = modelBox.innerHTML; // fresh picker for the new task
    wirePicker(ui, 'buy-models', { task: p.job.task, market: true, onPick: r => {
      model = r;
      document.getElementById('buy-model-picked')!.textContent = `${r.model.id} · ${r.variant.label}`;
    } });
  };
  el<HTMLSelectElement>('preset').onchange = () => { showUnit(); void openPrompt(); setupModel(); }; showUnit(); void openPrompt(); setupModel();
  const out = (html: string) => { document.getElementById('order-msg')!.innerHTML = html; };
  f.onsubmit = async e => {
    e.preventDefault();
    const btn = f.querySelector('button.primary') as HTMLButtonElement;
    btn.disabled = true;
    try {
      const p = presets.find(x => x.id === el<HTMLSelectElement>('preset').value);
      const file = el('file').files?.[0];
      const inputs = parseInputs(file ? await file.text() : el<HTMLTextAreaElement>('inputs').value);
      if (!inputs.length) throw new Error('Add inputs: a file or pasted lines.');
      const keyFile = el('key').files?.[0];
      if (!keyFile) throw new Error('Choose your key file.');
      const key = JSON.parse(await keyFile.text()) as { kid?: string; privateJwk?: JsonWebKey };
      if (!key.privateJwk?.x || !key.privateJwk.d) throw new Error('That is not a PageWatt buyer key file.');
      const origins = [...new Set(inputs.map(x => { try { return new URL(x.ref).origin + '/'; } catch { return ''; } }).filter(Boolean))].slice(0, 50);
      const deadline = el('deadline').value;
      const order: BuyOrder = {
        v: 1, kid: key.kid ?? await keyId(key.privateJwk.x), created: new Date().toISOString(),
        job: { ...promptJob(composer, isPrompt(), model && !isPrompt() ? { ...p.job, runtime: model.runtime, model: model.model } : p.job, el('name').value, origins), ...(el('computers').checked ? { devices: 'computers' as const } : {}) },
        inputs,
        bid: { usdPerUnit: Number(el('price').value), ...(el('minprice').value ? { minUsdPerUnit: Number(el('minprice').value) } : {}), budgetUsd: Number(el('budget').value), ...(deadline ? { deadline: new Date(deadline + 'T23:59:59').toISOString() } : {}) }
      };
      out('<div class="notice">Signing, then checking the sources (a few seconds)…</div>');
      const signed = await signOrder(order, key.privateJwk);
      const r = await api('POST', '/buy/orders', signed);
      go(`/buy/orders/${r.id}`);
    } catch (err) {
      out(`<div class="error">${esc((err as Error).message)}</div>`);
    } finally { btn.disabled = false; }
  };
}

// ---- One order ----

export async function orderPage(ui: Ui, id: string) {
  const { app, api, esc, when } = ui;
  const o = await api('GET', `/me/buyer/orders/${id}`);
  const st = o.job.status, pct = st?.tasks ? Math.round(100 * st.done / st.tasks) : 0;
  const results = `https://api.pagewatt.com${o.job.results}`;
  app.innerHTML = `
    <p class="small"><a href="/buy" data-nav>← Buy compute</a></p>
    <h1>${esc(o.name)} ${badge(o.state)}</h1>
    ${o.state === 'review' ? '<div class="notice">This order is being reviewed by a person, because the buyer is new or the order was flagged. The job is paused, and nothing is spent.</div>' : ''}
    ${o.note ? `<div class="notice">Note from PageWatt: ${esc(o.note)}</div>` : ''}
    ${o.flags.length ? `<div class="notice small"><b>Flagged by the automated checks:</b><ul>${o.flags.map((f: string) => `<li>${esc(f)}</li>`).join('')}</ul></div>` : ''}
    <div class="card">
      <table>
        <tr><th>Progress</th><td><div class="bar"><i style="width:${pct}%"></i></div><span class="small muted">${st ? `${st.done} of ${st.tasks} tasks · ${st.verified ?? 0} double-checked` : '—'}</span></td></tr>
        <tr><th>Bid</th><td>${o.minUsdPerHour != null ? `automatic, ${usd(o.minUsdPerHour, 3)} to ${usd(o.usdPerHour, 3)}${o.nowUsdPerHour != null ? `, bidding ${usd(o.nowUsdPerHour, 3)} now` : ''}` : `up to ${usd(o.usdPerHour, 2)}`} per reference hour${o.bid ? ` · ${esc(BID[o.bid.state] ?? o.bid.state)}` : ''}</td></tr>
        <tr><th>Spent</th><td>${usd(o.bid?.spentUsd ?? 0, 6)} of ${usd(o.budgetUsd)}</td></tr>
        <tr><th>Deadline</th><td>${when(o.deadline)}</td></tr>
        <tr><th>Market</th><td><code class="small">${esc(o.market)}</code></td></tr>
        <tr><th>Results</th><td><a href="${esc(results)}" target="_blank" rel="noopener">${esc(results)}</a> <span class="small muted">(JSON, pages with ?after=&lt;seq&gt;)</span></td></tr>
        <tr><th>Order id</th><td><code>${esc(o.id)}</code> <span class="small muted">· sent ${when(o.created)}</span></td></tr>
      </table>
      ${o.state === 'review' || o.state === 'live' ? '<p><button class="danger" id="cancel">Cancel this order</button></p>' : ''}
    </div>
    <div class="card">
      <h2>Receipts</h2>
      <p class="small muted">One per hour and selling site, signed by PageWatt (Ed25519). Check them against the key at
      <a href="https://api.pagewatt.com/v1/market/key">api.pagewatt.com/v1/market/key</a>.</p>
      ${o.receipts.length ? `<table><tr><th>Hour</th><th>Seller</th><th>Work</th><th>Amount</th><th>Signed</th></tr>
        ${o.receipts.map((r: any) => `<tr><td>${when(r.receipt.hour * 1000)}</td><td>${esc(r.receipt.seller)}</td><td>${(r.receipt.work / 1000).toFixed(1)} s</td>
          <td>${usd(r.receipt.amount / 1e9, 6)}</td><td>${r.signature ? 'yes' : 'soon'}</td></tr>`).join('')}</table>`
        : '<p class="muted small">There are no receipts yet. They are issued about an hour after the work.</p>'}
    </div>
    <div class="card">
      <h2>Automated checks</h2>
      <table><tr><th>Sampled page</th><th>Reachable</th><th>Text found</th></tr>
        ${(o.checks.pages as any[]).map(p => `<tr><td class="small">${esc(p.url)}</td><td>${p.status === null ? 'no answer' : `HTTP ${p.status}`}</td><td>${p.textFound === null ? '—' : p.textFound ? 'yes' : 'no'}</td></tr>`).join('')}</table>
    </div>`;
  const c = document.getElementById('cancel');
  if (c) c.onclick = async () => {
    if (!confirm('Cancel this order? The remaining work will not be processed, and nothing more is spent.')) return;
    await api('POST', `/me/buyer/orders/${id}/cancel`); void orderPage(ui, id);
  };
}

// ---- Public market page ----

interface Lender {
  id: string; label: string; online: boolean; editable: boolean; status: { state?: string; detail?: string } | null;
  settings: { market: boolean; idleMinutes: number; paused: boolean };
}

/** The member's own ways to take the open bids: their computers, with a button to work now, and this browser. */
async function provideCard(ui: Ui, el: HTMLElement) {
  const { api, esc } = ui;
  const d = await api<{ computers: Lender[]; sells: boolean }>('GET', '/me/computers').catch(() => null);
  if (!d) { el.hidden = true; return; } // a role without access to the computers
  const row = (c: Lender) => {
    const s = c.settings, takes = d.sells && s.market, now = takes && !s.paused && s.idleMinutes === 0;
    const state = !c.online ? 'Offline' : s.paused ? 'Paused from the dashboard' : !takes ? 'Does not take market work' : c.status?.detail || 'Online, waiting';
    const button = !c.editable || !c.online || !d.sells ? ''
      : now ? `<button type="button" data-lend="away" data-id="${esc(c.id)}">Only while I am away</button>`
        : `<button type="button" data-lend="now" data-id="${esc(c.id)}">Work now</button>`;
    return `<tr><td><a href="/computers#${esc(c.id)}" data-nav>${esc(c.label)}</a></td><td>${esc(state)}</td><td>${button}</td></tr>`;
  };
  el.innerHTML = `<h2>Provide capacity</h2>
    ${d.sells ? '' : '<p class="small">Your organization does not sell its capacity yet. A price has to be set first: <a href="/sell-capacity" data-nav>Sell capacity</a>.</p>'}
    ${d.computers.length ? `<table><tr><th>Computer</th><th>Status</th><th></th></tr>${d.computers.map(row).join('')}</table>
      <p class="small muted"><b>Work now</b> lets the computer take market work while it is in use, until it is changed back. The change applies within a few minutes, and the other limits (GPU share, hours, battery, full-screen apps) stay as set.</p>`
      : '<p class="small">No computer is connected. The <a href="https://pagewatt.com/download/">desktop worker</a> processes market work in the background.</p>'}
    <p class="small">A browser can also provide capacity without any installation: the <a href="https://overnight.pagewatt.com/" target="_blank" rel="noopener">overnight page</a> works while it stays open and visible and the device is charging.</p>
    <p class="small muted">An open bid is taken only if its price is at least your own, and not every bid is open to every seller.</p>`;
  el.querySelectorAll<HTMLButtonElement>('[data-lend]').forEach(b => b.onclick = async () => {
    b.disabled = true;
    const now = b.dataset.lend === 'now';
    try {
      await api('PUT', `/me/computers/${b.dataset.id}`, now ? { market: true, paused: false, idleMinutes: 0 } : { idleMinutes: 3 });
      toast(now ? 'Saved. The computer may now take market work while it is in use.' : 'Saved. The computer works after 3 minutes without keyboard or mouse.');
      await provideCard(ui, el);
    } catch (e) { toast((e as Error).message, 'error'); b.disabled = false; }
  });
}

export async function marketPage(ui: Ui, signedIn = false) {
  const { app, api, esc } = ui;
  let m = await api('GET', '/market');
  const markets = new Map<string, { task: string; model: string }>();
  const label = (id: string) => { const k = markets.get(id); return k ? `${esc(k.task)} <span class="small muted">${esc(k.model)}</span>` : esc(id.split('@')[0]); };
  const trades = (m.trades ?? []) as any[];
  const hour = (t: number) => new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  app.innerHTML = `
    <h1>Market</h1>
    <p class="muted">Readers' idle browser capacity, sold by the sites they read, to buyers running AI jobs on public content.
    A batch auction runs at most every ${m.interval} seconds, when a selling site's reader is ready to lend while bids are open.
    Everyone pays the same clearing price. ${m.fee ? `The fee is ${(m.fee * 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}% of each sale.` : 'Buyers pay the sites directly, and no fee is taken.'}</p>
    <p class="live-status" id="m-live"></p>
    <div class="card">
      <h2>Last price</h2>
      <div id="m-price"></div>
      <div id="charts"></div>
      <div id="m-markets"></div>
    </div>
    <div class="card" id="provide"><h2>Provide capacity</h2>${signedIn ? '<p class="small muted">Loading…</p>'
      : '<p class="small">Computers, browsers and sites can process the work of open bids. <a href="/login" data-nav>Log in</a> to connect a computer or to sell a site\'s idle capacity.</p>'}</div>
    <div class="card">
      <h2>Order book</h2>
      <p class="small muted">Open orders, grouped by price per reference hour. Participants are not identified.</p>
      <div id="m-book"></div>
      <div id="m-auctions"></div>
      <details><summary class="small">Show as a table</summary><div id="m-book-table"></div></details>
    </div>
    ${(m.places as any[] | undefined)?.length ? `<div class="card">
      <h2>Take part from a browser</h2>
      <p class="small muted">Anyone can process the work of the open bids by opening one of these pages of PageWatt and accepting its request. The page has to stay visible. The work is done for the site being read, and the reader is not paid.</p>
      <table><tr><th>Page</th><th>Asks now /h</th></tr>${(m.places as any[]).map(p => `<tr><td><a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.name)}</a></td><td>${usd(p.usdPerHour)}${p.auto ? ' <span class="small muted" title="Automatic price: it follows the market">auto</span>' : ''}</td></tr>`).join('')}</table>
    </div>` : ''}
    <div class="card">
      <h2>Latest work</h2>
      <div id="m-latest"></div>
    </div>
    <div class="card">
      <h2>Recent trades</h2>
      ${trades.length ? `${pagedTable('trades', ['Hour', 'Market', 'Work', 'Paid', 'Average price /h'],
          trades.map(t => [hour(t.hour), label(t.market), `${(t.referenceSeconds as number).toFixed(1)} s`, usd(t.usd, 4), usd(t.usdPerHour)]),
          trades.map(t => [new Date(t.hour).toISOString(), markets.get(t.market)?.model ?? t.market, t.referenceSeconds, t.usd, t.usdPerHour]), 'pagewatt-market-trades.csv')}
        <p class="small muted">Each row becomes a receipt signed by PageWatt once its hour closes.</p>`
        : `<p class="small muted">No trades have been recorded. Trades take place when bids are open and readers of selling sites are lending.</p>`}
    </div>`;
  let before: any = null, move = '';
  /** The parts that change between auctions, drawn again on every reading (open tooltips are left alone). */
  const paint = () => {
    for (const x of m.markets as any[]) markets.set(x.market, { task: x.task, model: x.model });
    const bids = m.book.bids as any[], asks = m.book.asks as any[];
    const bestBid = Math.max(0, ...bids.map(b => b.usdPerHour)), bestAsk = Math.min(Infinity, ...asks.map(a => a.usdPerHour));
    const waiting = bids.length > 0 && asks.length > 0 && bestBid >= bestAsk && asks.every(a => !a.forecastSeconds);
    const set = (id: string, html: string) => { const el = document.getElementById(id); if (el && !el.querySelector('.slot:hover')) el.innerHTML = html; };
    move = priceMove(before?.usdPerReferenceHour, m.usdPerReferenceHour) || move;
    set('m-price', `<p class="price">${m.usdPerReferenceHour === null ? '<span class="muted">No trade yet</span>' : `${usd(m.usdPerReferenceHour, 2)}${move} <span class="small muted">per ${term('reference-hour', 'reference hour')}</span>`}</p>
      <p class="small muted">A reference hour is a standard unit of GPU work: what a typical laptop graphics chip does in an hour.
      Last 24 h: ${(m.last24h.referenceHours as number).toFixed(3)} reference hours traded for ${usd(m.last24h.usd, 4)}.</p>`);
    set('m-markets', (m.markets as any[]).length ? `<table><tr><th>Market</th><th>Model</th><th>Price per unit</th><th>Open bids</th></tr>
        ${(m.markets as any[]).map(x => `<tr><td>${esc(x.task)}</td><td class="small">${esc(x.model)}</td><td>${x.usdPerUnit === null ? '—' : `${usd(x.usdPerUnit, 4)} per ${esc(x.unit)}`}</td><td>${x.bids}</td></tr>`).join('')}</table>` : '');
    set('m-book', bookChart(bids, asks, m.usdPerReferenceHour) + (waiting ? `<div class="notice small"><b>No trade is taking place at present.</b> The prices are compatible, since a buyer offers up to ${usd(bestBid)} and a site sells from ${usd(bestAsk)}.
        A trade also needs capacity online: a reader of a selling site, or a computer of a selling organization. None is lending at the moment.</div>` : ''));
    set('m-auctions', auctionStrip(m.recent ?? [], m.interval));
    set('m-book-table', `<table><tr><th>Bids: buyers pay up to</th><th>Asks: sites sell from</th></tr>
        <tr><td>${bids.map(b => `<b>${usd(b.usdPerHour)}</b> · ${label(b.market)} · ${b.orders} order${b.orders > 1 ? 's' : ''}${b.wantSeconds ? ` · ${b.wantSeconds} s wanted` : ''}${b.standing ? ' · PageWatt' : ''}`).join('<br>') || '<span class="muted">No open bid</span>'}</td>
        <td>${asks.map(a => `<b>${usd(a.usdPerHour)}</b> · ${a.sellers} site${a.sellers > 1 ? 's' : ''}${a.forecastSeconds ? ` · ${a.forecastSeconds} s expected` : ''}`).join('<br>') || '<span class="muted">No selling site</span>'}</td></tr></table>`);
    const seen = before?.latest?.[0]?.at ?? Infinity;
    set('m-latest', (m.latest as any[] | undefined)?.length ? `<table><tr><th>Time</th><th>Market</th><th>Done by</th><th>Work</th><th>Price /h</th></tr>${(m.latest as any[]).slice(0, 10).map(f => `<tr${f.at > seen ? ' class="fresh"' : ''}><td>${new Date(f.at).toLocaleTimeString()}</td><td>${label(f.market)}</td><td>${f.by === 'computer' ? 'A connected computer' : 'A reader of a site'}</td><td>${f.referenceSeconds.toFixed(1)} s</td><td>${usd(f.usdPerHour)}</td></tr>`).join('')}</table>`
        : '<p class="small muted">No work has been completed recently.</p>');
    before = m;
  };
  paint();
  marketCharts(document.getElementById('charts')!, async range => api('GET', `/market/history?range=${range}`));
  const live = liveStatus(document.getElementById('m-live')!);
  live.ok();
  const timer = setInterval(async () => {
    if (!document.getElementById('m-live')) return clearInterval(timer); // another page is shown
    if (document.hidden) return;
    try { m = await api('GET', '/market'); paint(); live.ok(); } catch { live.fail(); }
  }, m.interval * 1000);
  const provide = document.getElementById('provide')!;
  if (signedIn) await provideCard(ui, provide);
  if (location.hash === '#provide') provide.scrollIntoView({ block: 'start' });
}
