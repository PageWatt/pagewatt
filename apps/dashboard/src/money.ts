// Billing: a saved card to pay for market work (buyers, speedrun bids), and a Stripe Connect account to
// be paid for readers' work sold. Card details and bank details are entered on Stripe's pages only.

import type { Ui } from './buy.ts';
import { directBilling } from './direct.ts';
import { dialog, toast } from './org.ts';

const usd = (n: number, digits = 2) => `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const COUNTRIES: Array<[string, string]> = [['US', 'United States'], ['FR', 'France'], ['GB', 'United Kingdom'], ['DE', 'Germany'], ['ES', 'Spain'], ['IT', 'Italy'], ['NL', 'Netherlands'],
  ['BE', 'Belgium'], ['CH', 'Switzerland'], ['AT', 'Austria'], ['IE', 'Ireland'], ['PT', 'Portugal'], ['LU', 'Luxembourg'], ['SE', 'Sweden'], ['DK', 'Denmark'], ['FI', 'Finland'],
  ['NO', 'Norway'], ['PL', 'Poland'], ['CZ', 'Czechia'], ['CA', 'Canada'], ['AU', 'Australia'], ['NZ', 'New Zealand'], ['JP', 'Japan'], ['SG', 'Singapore'], ['HK', 'Hong Kong']];
const STATE: Record<string, string> = { succeeded: '<span class="badge ok">paid</span>', pending: '<span class="badge warn">pending</span>', failed: '<span class="badge warn">failed</span>' };

export async function billingPage(ui: Ui) {
  const { app, api, esc, when } = ui;
  const m = await api('GET', '/me/money');
  if (m.mode === 'direct') return directBilling(ui, m, () => void billingPage(ui));
  const q = new URLSearchParams(location.search);
  let notice = '';
  if (q.get('portal')) {
    try { const r = await api('POST', '/me/money/card/refresh'); notice = r.card ? `<div class="notice">Stripe will charge ${esc(r.card)}.</div>` : '<div class="notice">No card saved on Stripe yet.</div>'; }
    catch (e) { notice = `<div class="error">${esc((e as Error).message)}</div>`; }
    history.replaceState(null, '', '/billing');
  }
  if (q.get('payouts')) {
    try {
      const r = await api('POST', '/me/money/payouts/refresh');
      notice = r.payoutsEnabled ? '<div class="notice">Payouts are set up.</div>'
        : `<div class="notice">Stripe still needs some details before payouts can start${r.due?.length ? ` (${r.due.length} item${r.due.length > 1 ? 's' : ''})` : ''}. Use "Continue setup".</div>`;
    } catch (e) { notice = `<div class="error">${esc((e as Error).message)}</div>`; }
    history.replaceState(null, '', '/billing');
  }
  if (notice) Object.assign(m, await api('GET', '/me/money')); // the card or payouts may just have changed
  const p = m.paying, e = m.earning;
  const recent = (c: any) => c.state === 'succeeded' && c.created > Date.now() - m.disputeDays * 864e5;
  app.innerHTML = `
    <h1>Billing</h1>
    ${notice}
    ${m.testMode ? `<div class="notice small"><b>Test mode:</b> no real money moves. Use a Stripe test card such as <code>4242 4242 4242 4242</code>, any future date, any CVC.</div>` : ''}
    ${!m.enabled ? '<div class="error">Payments are not set up on this platform.</div>' : ''}
    <div class="card">
      <h2>Paying for market work</h2>
      <p class="small muted">For buyers' orders and sites' speedrun bids. Accepted work is charged every hour, in one charge per account, once
      it reaches ${usd(m.minChargeUsd)} (smaller amounts wait for the next charge). Every hour of work has a signed receipt.</p>
      <p>${m.card ? `Card: <b>${esc(m.card)}</b>` : '<span class="muted">No card yet.</span>'}
        <button class="${m.card ? '' : 'primary'}" id="portal">${m.card ? 'Manage card and invoices on Stripe' : 'Add a card on Stripe'}</button></p>
      <p class="small muted">Stripe stores your card, sends invoices by email and lists them in its portal. PageWatt does not receive card details.</p>
      <table>
        <tr><th>Work used</th><td>${usd(p.usedUsd, 4)}</td><th>Charged</th><td>${usd(p.chargedUsd)}</td><th>Not charged yet</th><td>${usd(p.unbilledUsd, 4)}</td></tr>
      </table>
      ${p.charges.length ? `<h3 class="small">Charges</h3><table><tr><th>Date</th><th>Amount</th><th>State</th><th></th></tr>
        ${p.charges.map((c: any) => `<tr><td>${when(c.created)}</td><td>${c.invoiceUrl ? `<a href="${esc(c.invoiceUrl)}" target="_blank" rel="noopener">${usd(c.usd)}</a>` : usd(c.usd)}${c.refundedUsd ? ` <span class="small muted">(${usd(c.refundedUsd)} refunded)</span>` : ''}</td>
          <td>${STATE[c.state] ?? esc(c.state)}${c.error ? `<div class="small muted">${esc(c.error)}</div>` : ''}</td>
          <td>${recent(c) ? `<button data-contest="${esc(c.id)}">Contest</button>` : ''}</td></tr>`).join('')}</table>
        <p class="small muted">If a charge fails, your open bids stop until the card works again.</p>` : ''}
      ${p.disputes.length ? `<h3 class="small">Contested charges</h3><table><tr><th>Date</th><th>Reason</th><th>Outcome</th></tr>
        ${p.disputes.map((d: any) => `<tr><td>${when(d.created)}</td><td class="small">${esc(d.reason)}</td><td>${d.state === 'open' ? 'being reviewed' : d.state === 'refunded' ? `refunded ${usd(d.cents / 100)}` : 'not refunded'}${d.note ? `<div class="small muted">${esc(d.note)}</div>` : ''}</td></tr>`).join('')}</table>` : ''}
    </div>
    <div class="card">
      <h2>Getting paid</h2>
      <p class="small muted">When your site sells its readers' idle capacity, you earn the clearing price minus the platform fee. Payouts go out every Monday
      through Stripe for work that buyers have paid and that is past the ${m.disputeDays}-day dispute window. PageWatt never holds your money: Stripe does.</p>
      ${e.payoutsEnabled ? '<p><span class="badge ok">payouts on</span> <button id="express">Open your Stripe dashboard</button> <span class="small muted">payouts, bank details, tax forms</span></p>'
        : e.account ? '<p><span class="badge warn">setup not finished</span> <button class="primary" id="payouts">Continue setup</button></p>'
        : `<form class="row" id="payouts-form"><label>Country <select name="country">${COUNTRIES.map(([c, n]) => `<option value="${c}">${n}</option>`).join('')}</select></label>
            <button class="primary">Set up payouts with Stripe</button></form>`}
      <table>
        <tr><th>Earned</th><td>${usd(e.earnedUsd, 4)}</td><th>Paid by buyers</th><td>${usd(e.paidByBuyersUsd, 4)}</td><th>Ready to send</th><td>${usd(e.payableUsd, 4)}</td><th>Sent</th><td>${usd(e.sentUsd)}</td></tr>
      </table>
      ${e.transfers.length ? `<h3 class="small">Payouts</h3><table><tr><th>Date</th><th>Amount</th><th>State</th></tr>
        ${e.transfers.map((t: any) => `<tr><td>${when(t.created)}</td><td>${usd(t.usd)}</td><td>${STATE[t.state] ?? esc(t.state)}${t.error ? `<div class="small muted">${esc(t.error)}</div>` : ''}</td></tr>`).join('')}</table>` : ''}
    </div>
    <div id="msg"></div>`;

  const msg = (html: string) => { document.getElementById('msg')!.innerHTML = html; };
  const redirect = async (path: string, body?: unknown) => {
    try { location.href = (await api('POST', path, body)).url; } catch (err) { msg(`<div class="error">${esc((err as Error).message)}</div>`); }
  };
  document.getElementById('portal')!.onclick = () => void redirect('/me/money/portal');
  const express = document.getElementById('express');
  if (express) express.onclick = () => void redirect('/me/money/payouts/dashboard');
  const pay = document.getElementById('payouts');
  if (pay) pay.onclick = () => void redirect('/me/money/payouts');
  const pf = document.getElementById('payouts-form') as HTMLFormElement | null;
  if (pf) pf.onsubmit = ev => { ev.preventDefault(); void redirect('/me/money/payouts', { country: (pf.elements.namedItem('country') as HTMLSelectElement).value }); };
  app.querySelectorAll<HTMLButtonElement>('[data-contest]').forEach(b => b.onclick = async () => {
    const v = await dialog({ title: 'Contest this charge', confirm: 'Send', esc, body: `
      <p>Describe the problem with the work to which this charge applies. The dispute is reviewed by a person, and refunds are made to your card.</p>
      <label class="field">What was wrong<textarea name="reason" rows="4" required minlength="10" maxlength="2000" placeholder="e.g. which results failed and why"></textarea></label>` });
    if (!v) return;
    try { await api('POST', '/me/money/disputes', { charge: b.dataset.contest, reason: v.reason }); toast('The dispute was sent and will be reviewed.'); void billingPage(ui); }
    catch (err) { msg(`<div class="error">${esc((err as Error).message)}</div>`); }
  });
}
