// Billing with direct payments: the tabs this organization owes and is owed, the payments on both sides,
// and how its buyers pay it. PageWatt never receives or sends this money (platform: direct.ts).

import type { Ui } from './buy.ts';
import { dialog, toast } from './org.ts';

interface Pay { id: string; usd: number; reference?: string | null; created: number }
interface Tab {
  site: string; siteName: string; usedUsd: number; paidUsd: number; owedUsd: number; openCents: number; limitUsd: number;
  due: number | null; overdue: boolean; sent: Pay | null; rejected: Pay | null;
}
interface Owe extends Tab { payee: string; link: string | null; note: string | null }
interface Owed extends Tab { payer: string; buyer: string }
interface Payment extends Pay { siteName: string; buyer: string; kind: 'paid' | 'waived'; state: 'sent' | 'confirmed' | 'rejected' }
export interface DirectMoney {
  mode: 'direct'; statementUsd: number; dueDays: number; terms: number | null; /** The platform owner's organization. */ paysNobody?: boolean;
  details: { link: string | null; note: string | null; limitUsd: number };
  paying: { tabs: Owe[]; payments: Payment[] }; earning: { tabs: Owed[]; payments: Payment[] };
}

const usd = (n: number, digits = 2) => `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
/** Amounts under a cent are shown as such, not as $0.00. */
const owed = (n: number) => n > 0 && n < 0.01 ? 'less than $0.01' : usd(Math.floor(n * 100 + 1e-6) / 100);
const host = (url: string) => { try { return new URL(url).host; } catch { return url; } };
const STATE: Record<Payment['state'], string> = { sent: '<span class="badge warn">waiting for the site</span>', confirmed: '<span class="badge ok">received</span>', rejected: '<span class="badge warn">not received</span>' };

export function directBilling(ui: Ui, m: DirectMoney, reload: () => void) {
  const { app, api, esc, when } = ui;
  const day = (t: number) => new Date(t).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });

  const oweState = (t: Owe) => t.sent ? `<span class="badge warn">payment sent</span><div class="small muted">${usd(t.sent.usd)}, waiting for the site to confirm it</div>`
    : t.overdue ? `<span class="badge warn">overdue</span><div class="small muted">was due ${day(t.due!)}</div>`
    : t.rejected ? `<span class="badge warn">not received</span><div class="small muted">the site did not receive ${usd(t.rejected.usd)}</div>`
    : t.due ? `<span class="badge warn">to pay</span><div class="small muted">by ${day(t.due)}</div>` : '<span class="muted small">nothing due yet</span>';
  const owedState = (t: Owed) => t.sent
    ? `<span class="badge warn">payment sent</span><div class="small muted">${usd(t.sent.usd)} on ${day(t.sent.created)}${t.sent.reference ? `, reference “${esc(t.sent.reference)}”` : ''}</div>`
    : t.overdue ? `<span class="badge warn">overdue</span><div class="small muted">was due ${day(t.due!)}</div>`
    : t.rejected ? `<span class="badge warn">not received</span><div class="small muted">${usd(t.rejected.usd)}</div>`
    : t.due ? `<span class="small muted">due ${day(t.due)}</span>` : '<span class="muted small">running</span>';

  const payments = (list: Payment[], mine: boolean) => list.length ? `<h3 class="small">Payments</h3><table>
      <tr><th>Date</th><th>${mine ? 'Site' : 'Buyer'}</th><th>Amount</th><th>Reference</th><th>State</th></tr>
      ${list.map(p => `<tr><td>${when(p.created)}</td><td>${esc(mine ? p.siteName : p.buyer)}</td><td>${usd(p.usd)}</td><td class="small">${esc(p.reference ?? '—')}</td>
        <td>${p.kind === 'waived' ? '<span class="badge">written off</span>' : STATE[p.state]}</td></tr>`).join('')}</table>` : '';

  app.innerHTML = `
    <h1>Billing</h1>
    <p class="muted">Buyers pay the sites that processed their work directly. PageWatt calculates what is owed from signed receipts. It does not receive, hold or send
    the money, and takes no fee. Invoices, taxes and refunds are handled between the buyer and the site.</p>
    <div class="card">
      <h2>Payments to sites</h2>
      ${m.paysNobody ? '<div class="notice">This organization belongs to the operator of PageWatt. Its orders run only on its own sites, so they never create an amount to pay. Work on other sites uses credits.</div>' : m.terms ? '' : `<form id="terms" class="notice">
        <p><b>Agreement for buyers.</b> Orders and speed-up bids can be placed once this is accepted.</p>
        <label><input type="checkbox" name="ok" required> My organization will pay each site directly for the accepted work shown on its signed receipts,
        within ${m.dueDays} days of a statement, and accepts the <a href="https://pagewatt.com/terms/" target="_blank" rel="noopener">terms of use</a>.</label>
        <p><button class="primary">Accept</button></p></form>`}
      <p class="small muted">The amount owed to each site adds up until it reaches ${usd(m.statementUsd, 0)}. The payment is then due within ${m.dueDays} days. It can also be made earlier.
      When the amount reaches the limit set by a site, that site stops processing your orders until it confirms a payment. An overdue payment stops all open bids.</p>
      ${m.paying.tabs.length ? `<table><tr><th>Site</th><th>Work bought</th><th>Paid</th><th>Owed</th><th>State</th><th></th></tr>
        ${m.paying.tabs.map((t, i) => `<tr><td>${esc(t.siteName)}</td><td>${owed(t.usedUsd)}</td><td>${usd(t.paidUsd)}</td><td><b>${owed(t.owedUsd)}</b><div class="small muted">limit ${usd(t.limitUsd, 0)}</div></td>
          <td>${oweState(t)}</td><td>${t.openCents >= 1 ? (t.link || t.note ? `<button data-pay="${i}" class="${t.due ? 'primary' : ''}">Pay</button>` : '<span class="small muted">The site has not said how it is paid.</span>') : ''}</td></tr>`).join('')}</table>`
        : '<p class="muted">Nothing is owed. Amounts appear about an hour after the work.</p>'}
      ${payments(m.paying.payments, true)}
    </div>
    <div class="card">
      <h2>Getting paid</h2>
      <p class="small muted">Buyers of your readers' or devices' capacity see these details and pay you with them. They are needed before capacity can be sold. The <a href="https://pagewatt.com/terms/" target="_blank" rel="noopener">terms of use</a> describe the obligations of sellers.</p>
      <form id="details">
        <label class="field">Payment link<input type="url" name="link" maxlength="500" placeholder="https://" value="${esc(m.details.link ?? '')}"></label>
        <p class="small muted">The address of your own payment page, for example a Stripe payment link where the buyer enters the amount, or a PayPal.me link.</p>
        <label class="field">Instructions<textarea name="note" rows="3" maxlength="500" placeholder="For example bank transfer details, or how to ask for an invoice">${esc(m.details.note ?? '')}</textarea></label>
        <label class="field">Most one buyer may owe each of your sites, in USD<input type="number" name="limit" min="${m.statementUsd}" max="1000" step="1" required value="${m.details.limitUsd}"></label>
        <p class="small muted">This is the most that can be lost if a buyer does not pay. A higher limit lets a regular buyer use more of your capacity between two payments.</p>
        <button class="primary">Save</button>
      </form>
      ${m.earning.tabs.length ? `<h3 class="small">Buyers</h3><table><tr><th>Buyer</th><th>Site</th><th>Work sold</th><th>Received</th><th>Owed to you</th><th>State</th><th></th></tr>
        ${m.earning.tabs.map((t, i) => `<tr><td>${esc(t.buyer)}</td><td>${esc(t.siteName)}</td><td>${owed(t.usedUsd)}</td><td>${usd(t.paidUsd)}</td><td><b>${owed(t.owedUsd)}</b></td><td>${owedState(t)}</td>
          <td>${t.sent ? `<button class="primary" data-confirm="${esc(t.sent.id)}">Received</button> <button data-reject="${esc(t.sent.id)}">Not received</button>` : t.openCents >= 1 ? `<button data-record="${i}">Record</button>` : ''}</td></tr>`).join('')}</table>` : ''}
      ${payments(m.earning.payments, false)}
    </div>`;

  const act = async (work: () => Promise<unknown>, done: string) => {
    try { await work(); toast(done); reload(); } catch (e) { toast((e as Error).message, 'error'); }
  };
  const submit = (id: string, run: (f: HTMLFormElement) => void) => {
    const f = document.getElementById(id) as HTMLFormElement | null;
    if (f) f.onsubmit = e => { e.preventDefault(); run(f); };
  };
  const value = (f: HTMLFormElement, name: string) => (f.elements.namedItem(name) as HTMLInputElement).value;
  submit('terms', () => void act(() => api('POST', '/me/money/terms', {}), 'Accepted. Orders can now be placed.'));
  submit('details', f => void act(() => api('PUT', '/me/money/details', { link: value(f, 'link'), note: value(f, 'note'), limitUsd: Number(value(f, 'limit')) }), 'Saved.'));

  const click = (attr: string, run: (v: string) => void) => app.querySelectorAll<HTMLButtonElement>(`[data-${attr}]`).forEach(b => { b.onclick = () => run(b.dataset[attr]!); });
  click('pay', async i => {
    const t = m.paying.tabs[Number(i)]!, amount = usd(t.openCents / 100);
    const v = await dialog({ title: `Pay ${t.siteName}`, confirm: 'I have paid', esc, body: `
      <p>Amount owed: <b>${amount}</b></p>
      ${t.link ? `<p><a href="${esc(t.link)}" target="_blank" rel="noopener noreferrer">Open the site's payment page</a> <span class="small muted">at ${esc(host(t.link))}</span></p>` : ''}
      ${t.note ? `<p class="small muted">Instructions from the site:</p><p style="white-space:pre-wrap">${esc(t.note)}</p>` : ''}
      <p class="small muted">These details were entered by the site and have not been checked by PageWatt. After paying, enter the amount below so that the site can confirm it.</p>
      <label class="field">Amount paid, in USD<input type="number" name="usd" min="0.01" max="${(t.openCents / 100).toFixed(2)}" step="0.01" required value="${(t.openCents / 100).toFixed(2)}"></label>
      <label class="field">Reference (optional)<input type="text" name="reference" maxlength="100" placeholder="e.g. the payment or invoice number"></label>` });
    if (v) void act(() => api('POST', '/me/money/pay', { site: t.site, payee: t.payee, cents: Math.round(Number(v.usd) * 100), reference: v.reference }), 'The site was asked to confirm the payment.');
  });
  click('confirm', id => void act(() => api('POST', `/me/money/payments/${id}/confirm`, {}), 'Payment confirmed.'));
  click('reject', async id => {
    const v = await dialog({ title: 'Payment not received?', confirm: 'Not received', esc, body: '<p>The buyer is told that the payment did not arrive, and the amount stays owed. The payment can still be recorded if it arrives later.</p>' });
    if (v) void act(() => api('POST', `/me/money/payments/${id}/reject`, {}), 'The buyer was told.');
  });
  click('record', async i => {
    const t = m.earning.tabs[Number(i)]!, max = (t.openCents / 100).toFixed(2);
    const v = await dialog({ title: `Record for ${t.buyer}`, confirm: 'Record', esc, body: `
      <label class="field">What happened<select name="kind"><option value="paid">A payment was received</option><option value="waived">An amount is written off</option></select></label>
      <label class="field">Amount, in USD<input type="number" name="usd" min="0.01" max="${max}" step="0.01" required value="${max}"></label>
      <p class="small muted">This cannot be undone.</p>` });
    if (v) void act(() => api('POST', '/me/money/record', { buyer: t.payer, site: t.site, cents: Math.round(Number(v.usd) * 100), kind: v.kind }), 'Recorded.');
  });
}
