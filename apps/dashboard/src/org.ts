// Organization settings (SPEC §3.5): members and roles, invitations, shared sites, API keys overview,
// audit log, sessions and general settings. Plus the organization picker in the header and the page
// that accepts an invitation. Every action is checked again by the platform; hiding a control here is
// only so people don't see buttons their role can't use.
//
// Styles: org.css (custom properties only, light / dark / system themes, usable from 360px wide).

import type { Ui } from './buy.ts';
import { wipeOrigin } from '../../../packages/design/wipe.ts';
import './org.css';

export interface MeInfo {
  id: string; email: string;
  /** Display name the person chose (PUT /me/name); the email shows when there is none. */
  name?: string | null;
  org: { id: string; name: string; personal: boolean; role: string };
  orgs: Array<{ id: string; name: string; personal: boolean; role: string }>;
  permissions: string[];
  sites: any[];
  twoFactor?: boolean; restricted?: 'enroll' | null; graceUntil?: number | null;
  /** Shows the admin console link (platform owner only). Not a permission. */
  platformAdmin?: boolean;
}

const TABS: Array<[string, string]> = [['members', 'Members'], ['sites', 'Shared sites'], ['api-keys', 'API keys'], ['audit', 'Audit log'], ['security', 'Sessions'], ['settings', 'Settings']];
const ROLE_LABEL: Record<string, string> = { owner: 'Owner', admin: 'Admin', developer: 'Developer', billing: 'Billing', viewer: 'Viewer' };
const ACTION_LABEL: Record<string, string> = {
  'org.create': 'Created the organization', 'org.rename': 'Renamed the organization', 'member.invite': 'Invited a member', 'invite.revoke': 'Withdrew an invitation',
  'invite.accept': 'Joined', 'invite.decline': 'Declined an invitation', 'member.role': 'Changed a role', 'member.remove': 'Removed a member', 'member.leave': 'Left',
  'ownership.transfer': 'Transferred ownership', 'site.add': 'Added a site', 'site.verify': 'Verified a site', 'site.remove': 'Removed a site', 'site.idle': 'Changed the idle choice',
  'site.sell': 'Changed selling', 'site.share': 'Shared a site', 'site.unshare': 'Stopped sharing a site', 'share.receive': 'Received a shared site', 'share.drop': 'Dropped a shared site',
  'key.create': 'Created an API key', 'key.revoke': 'Revoked an API key', 'webhook.set': 'Set a webhook', 'webhook.remove': 'Removed a webhook',
  'billing.card': 'Saved a card', 'billing.card.remove': 'Removed the card', 'billing.payouts': 'Started payouts setup', 'billing.dispute': 'Contested a charge',
  'billing.terms': 'Agreed to pay sites directly', 'billing.details': 'Changed the payment details', 'billing.paid': 'Marked a payment as sent', 'billing.received': 'Confirmed a payment',
  'billing.notreceived': 'Reported a payment as not received', 'billing.waived': 'Wrote off an amount',
  'buyer.create': 'Became a buyer', 'buyer.key.add': 'Added a signing key', 'buyer.key.revoke': 'Revoked a signing key', 'order.cancel': 'Cancelled an order',
  'speedrun.place': 'Placed a speed-up bid', 'speedrun.cancel': 'Stopped a speed-up bid',
  '2fa.enable': 'Turned on two-factor authentication', '2fa.disable': 'Turned off two-factor authentication', '2fa.failed': 'Typed a wrong 2FA code', 'job.done': 'A job finished', 'webhook.fail': 'A webhook failed',
  '2fa.recovery_used': 'Used a recovery code', '2fa.recovery_regenerate': 'Made new recovery codes', '2fa.reset': "Reset a member's 2FA",
  'org.2fa_policy': 'Changed the 2FA requirement', 'org.delete': 'Deleted the organization', 'org.restore': 'Restored the organization'
};

export const roleBadge = (role: string) => `<span class="role role-${role}">${ROLE_LABEL[role] ?? role}</span>`;
const initial = (s: string) => (s[0] ?? '?').toUpperCase();
const ago = (t: number | null | undefined) => {
  if (!t) return '—';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};
const day = (t: number | null | undefined) => (t ? new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
const empty = (title: string, text: string) => `<div class="empty"><b>${title}</b><p>${text}</p></div>`;
/** Tables scroll sideways inside their card on narrow screens. */
const table = (inner: string, id = '') => `<div class="table-wrap"><table class="table"${id ? ` id="${id}"` : ''}>${inner}</table></div>`;

// ---- Dialogs ----

/** A modal dialog. Resolves with the form's values when confirmed, null when cancelled. */
export function dialog(opts: { title: string; body: string; confirm: string; danger?: boolean; esc: Ui['esc'] }): Promise<Record<string, string> | null> {
  return new Promise(resolve => {
    const d = document.createElement('dialog');
    d.className = 'modal';
    d.innerHTML = `<form method="dialog">
      <header><h2>${opts.esc(opts.title)}</h2><button type="button" class="x" aria-label="Close">×</button></header>
      <div class="modal-body">${opts.body}</div>
      <footer><button type="button" class="cancel">Cancel</button><button type="submit" class="${opts.danger ? 'danger-solid' : 'primary'}">${opts.esc(opts.confirm)}</button></footer>
    </form>`;
    document.body.append(d);
    const done = (v: Record<string, string> | null) => { d.close(); d.remove(); resolve(v); };
    d.querySelector('.x')!.addEventListener('click', () => done(null));
    d.querySelector('.cancel')!.addEventListener('click', () => done(null));
    d.addEventListener('cancel', e => { e.preventDefault(); done(null); });
    d.querySelector('form')!.addEventListener('submit', e => {
      e.preventDefault();
      const f = e.target as HTMLFormElement;
      if (!f.reportValidity()) return;
      done(Object.fromEntries([...new FormData(f)].map(([k, v]) => [k, String(v)])));
    });
    d.showModal();
    (d.querySelector('input, select') as HTMLElement | null)?.focus();
  });
}
export const confirmDialog = async (ui: Ui, title: string, text: string, confirm: string, danger = true) =>
  (await dialog({ title, body: `<p>${text}</p>`, confirm, danger, esc: ui.esc })) !== null;

export function toast(text: string, kind: 'ok' | 'error' = 'ok') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.setAttribute('role', 'status');
  t.textContent = text;
  document.body.append(t);
  setTimeout(() => t.remove(), 4000);
}

// ---- Header: organization picker ----

export function orgPicker(ui: Ui, me: MeInfo): string {
  const { esc } = ui;
  return `<details class="picker" id="org-picker">
    <summary aria-label="Switch organization"><span class="org-dot">${esc(initial(me.org.name))}</span><span class="org-name">${esc(me.org.personal ? 'Personal' : me.org.name)}</span><span class="caret">▾</span></summary>
    <div class="menu">
      <div class="menu-head">Organizations</div>
      ${me.orgs.map(o => `<button class="menu-item${o.id === me.org.id ? ' current' : ''}" data-org="${esc(o.id)}">
        <span class="org-dot">${esc(initial(o.name))}</span><span class="grow">${esc(o.personal ? `Personal (${o.name})` : o.name)}</span>${roleBadge(o.role)}<span class="check">${o.id === me.org.id ? '✓' : ''}</span></button>`).join('')}
      <div class="menu-sep"></div>
      <a class="menu-item" href="/org" data-nav>Organization settings</a>
      <button class="menu-item" data-new-org>Create organization…</button>
    </div>
  </details>`;
}

export function bindOrgPicker(ui: Ui, me: MeInfo) {
  const el = document.getElementById('org-picker') as HTMLDetailsElement | null;
  if (!el) return;
  document.addEventListener('click', e => { if (!el.contains(e.target as Node)) el.open = false; });
  el.querySelectorAll<HTMLButtonElement>('[data-org]').forEach(b => b.onclick = async () => {
    el.open = false;
    if (b.dataset.org === me.org.id) return;
    try { await ui.api('POST', `/me/orgs/${b.dataset.org}/switch`); ui.go('/'); } catch (e) { toast((e as Error).message, 'error'); }
  });
  el.querySelector<HTMLButtonElement>('[data-new-org]')!.onclick = async () => { el.open = false; await createOrg(ui); };
  el.querySelectorAll('a[data-nav]').forEach(a => a.addEventListener('click', () => { el.open = false; }));
}

async function createOrg(ui: Ui) {
  const v = await dialog({
    title: 'Create an organization', confirm: 'Create', esc: ui.esc,
    body: `<label class="field">Name<input name="name" required minlength="2" maxlength="80" placeholder="e.g. Example Press"></label>
      <p class="small muted">You become the owner of the new organization and can invite members, add sites and set up billing. Your personal organization is not affected.</p>`
  });
  if (!v) return;
  try { await ui.api('POST', '/me/orgs', { name: v.name }); toast(`Created ${v.name}.`); ui.go('/org'); } catch (e) { toast((e as Error).message, 'error'); }
}

// ---- Invitation link: /invite#token=… ----

export async function invitePage(ui: Ui) {
  const { app, api, esc } = ui;
  const token = new URLSearchParams(location.hash.slice(1)).get('token') ?? sessionStorage.getItem('pw_invite');
  sessionStorage.removeItem('pw_invite');
  const mine = (await api('GET', '/me/invites')).invites as any[];
  app.innerHTML = `
    <div class="card narrow">
      <h1>Invitations</h1>
      <div id="inv-msg"></div>
      ${token ? `<p>You opened an invitation link. Accept it to join the organization with the role it gives you.</p>
        <button class="primary" id="accept-token">Accept the invitation</button>` : ''}
      ${mine.length ? table(`<thead><tr><th>Organization</th><th>Role</th><th>Invited by</th><th>Expires</th><th></th></tr></thead><tbody>
        ${mine.map(i => `<tr><td><b>${esc(i.name)}</b></td><td>${roleBadge(i.role)}</td><td>${esc(i.invitedBy ?? '—')}</td><td>${day(i.expires)}</td>
          <td class="actions"><button class="primary" data-accept="${esc(i.id)}">Accept</button> <button data-decline="${esc(i.id)}">Decline</button></td></tr>`).join('')}</tbody>`)
        : token ? '' : empty('No pending invitations', 'Invitations sent to your email address appear here.')}
    </div>`;
  const accepted = () => { toast('You joined the organization.'); history.replaceState(null, '', '/'); ui.go('/org'); };
  document.getElementById('accept-token')?.addEventListener('click', async () => {
    try { await api('POST', '/me/invites/accept', { token }); accepted(); }
    catch (e) { document.getElementById('inv-msg')!.innerHTML = `<div class="error">${esc((e as Error).message)}</div>`; }
  });
  app.querySelectorAll<HTMLButtonElement>('[data-accept]').forEach(b => b.onclick = async () => {
    try { await api('POST', '/me/invites/accept', { id: b.dataset.accept }); accepted(); } catch (e) { toast((e as Error).message, 'error'); }
  });
  app.querySelectorAll<HTMLButtonElement>('[data-decline]').forEach(b => b.onclick = async () => {
    if (!(await confirmDialog(ui, 'Decline the invitation?', 'You can be invited again later.', 'Decline'))) return;
    await api('POST', `/me/invites/${b.dataset.decline}/decline`); ui.go('/invite');
  });
}

// ---- Organization settings: /org/:tab ----

export async function orgPage(ui: Ui, tab: string) {
  const { app, api, esc } = ui;
  if (!TABS.some(([t]) => t === tab)) tab = 'members';
  const [o, invites] = await Promise.all([api('GET', '/me/org'), api('GET', '/me/invites').then(r => r.invites as any[]).catch(() => [])]);
  const may = (a: string) => (o.permissions as string[]).includes(a);
  app.innerHTML = `
    <div class="page-head">
      <div class="crumbs">Organization</div>
      <h1>${esc(o.org.personal ? `Personal (${o.org.name})` : o.org.name)} ${roleBadge(o.me.role)}</h1>
      <div class="small muted id-line">Organization ID <code id="org-id">${esc(o.org.id)}</code> <button class="link" id="copy-org">Copy</button>
        <span class="sep">·</span> created ${day(o.org.created)}</div>
    </div>
    ${invites.length ? `<div class="notice">You have ${invites.length} pending invitation${invites.length > 1 ? 's' : ''}. <a href="/invite" data-nav>Review</a></div>` : ''}
    <nav class="tabs" aria-label="Organization settings">${TABS.filter(([t]) => t !== 'audit' || may('audit.view')).map(([t, label]) => `<a href="/org/${t}" data-nav class="${t === tab ? 'active' : ''}"${t === tab ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav>
    <div id="tab"></div>`;
  document.getElementById('copy-org')!.onclick = async () => { await navigator.clipboard.writeText(o.org.id); toast('Organization ID copied.'); };
  const el = document.getElementById('tab')!;
  const reload = () => void orgPage(ui, tab);
  const fail = (e: unknown) => toast((e as Error).message, 'error');

  if (tab === 'members') {
    const manage = may('members.manage'), owners = may('owners.manage');
    const editable = (m: any) => manage && m.id !== o.me.id && (m.role !== 'owner' || owners);
    const roleOptions = (current: string) => (o.roles as any[]).filter(r => owners || r.role !== 'owner')
      .map(r => `<option value="${r.role}" ${r.role === current ? 'selected' : ''}>${ROLE_LABEL[r.role]}</option>`).join('');
    el.innerHTML = `
      <div class="card flush">
        <div class="toolbar">
          <div><h2>Members</h2><p class="small muted">${o.members.length} member${o.members.length > 1 ? 's' : ''}. Each person logs in with their own email; roles decide what they can do here.</p></div>
          <div class="row"><input type="search" id="filter" placeholder="Filter by email" aria-label="Filter members">
            ${manage ? '<button class="primary" id="invite">Invite member</button>' : ''}</div>
        </div>
        ${o.security?.require2fa ? `<p class="small muted pad">Two-factor authentication is required for every member${o.security.graceDays ? ` (${o.security.graceDays}-day grace period)` : ''}.</p>` : ''}
        ${table(`<thead><tr><th>Member</th><th>Role</th><th>2FA</th><th>Joined</th><th class="actions"></th></tr></thead><tbody>
          ${o.members.map((m: any) => `<tr data-email="${esc(m.email)}">
            <td><div class="person"><span class="avatar">${esc(initial(m.email))}</span><div><b>${esc(m.email)}</b>${m.id === o.me.id ? ' <span class="tag">You</span>' : ''}</div></div></td>
            <td>${editable(m) ? `<select data-role="${esc(m.id)}" aria-label="Role of ${esc(m.email)}">${roleOptions(m.role)}</select>` : roleBadge(m.role)}</td>
            <td>${m.twoFactor ? '<span class="tag ok">On</span>' : `<span class="tag${o.security?.require2fa ? ' warn' : ''}">Off</span>`}</td>
            <td class="muted nowrap">${day(m.joined)}</td>
            <td class="actions">${owners && m.twoFactor && m.id !== o.me.id ? `<button data-reset2fa="${esc(m.id)}" data-email="${esc(m.email)}">Reset 2FA</button> ` : ''}${editable(m) ? `<button class="danger" data-remove="${esc(m.id)}" data-email="${esc(m.email)}">Remove</button>` : ''}
              ${m.id === o.me.id ? '<a href="/org/settings" data-nav class="small">Leave…</a>' : ''}</td></tr>`).join('')}
        </tbody>`, 'members')}
      </div>
      ${manage ? `<div class="card flush">
        <div class="toolbar"><div><h2>Pending invitations</h2><p class="small muted">Links are valid 7 days and work once, only for the invited address.</p></div></div>
        ${o.invites.length ? table(`<thead><tr><th>Email</th><th>Role</th><th>Invited by</th><th>Expires</th><th class="actions"></th></tr></thead><tbody>
          ${o.invites.map((i: any) => `<tr><td><b>${esc(i.email)}</b></td><td>${roleBadge(i.role)}</td><td class="muted">${esc(i.invitedBy ?? '—')}</td><td class="muted nowrap">${day(i.expires)}</td>
            <td class="actions"><button data-resend="${esc(i.email)}" data-role-of="${esc(i.role)}">Resend</button> <button class="danger" data-revoke="${esc(i.id)}" data-email="${esc(i.email)}">Withdraw</button></td></tr>`).join('')}
          </tbody>`) : empty('No pending invitations', 'Invite people by email: they join once they log in with that address.')}
      </div>` : ''}
      <div class="card flush">
        <div class="toolbar"><div><h2>Roles</h2></div></div>
        ${table(`<tbody>${(o.roles as any[]).map(r => `<tr><td class="role-col">${roleBadge(r.role)}</td><td class="muted wrap">${esc(r.info)}</td></tr>`).join('')}</tbody>`)}
        <p class="small muted pad">A site shared by another organization gives at most the role it was shared with (viewer or developer), on that site only.</p>
      </div>`;
    (document.getElementById('filter') as HTMLInputElement).oninput = e => {
      const q = (e.target as HTMLInputElement).value.trim().toLowerCase();
      el.querySelectorAll<HTMLTableRowElement>('#members tbody tr').forEach(tr => { tr.hidden = !!q && !tr.dataset.email!.includes(q); });
    };
    const invite = async (email = '', role = 'developer') => {
      const v = await dialog({
        title: 'Invite a member', confirm: 'Send invitation', esc,
        body: `<label class="field">Email address<input type="email" name="email" required value="${esc(email)}" placeholder="name@example.com" autocomplete="off"></label>
          <fieldset class="field"><legend>Role</legend>${(o.roles as any[]).filter(r => owners || r.role !== 'owner').map(r => `<label class="radio-card">
            <input type="radio" name="role" value="${r.role}" ${r.role === role ? 'checked' : ''}><span>${roleBadge(r.role)}<span class="small muted">${esc(r.info)}</span></span></label>`).join('')}</fieldset>`
      });
      if (!v) return;
      try {
        const r = await api('POST', '/me/org/invites', { email: v.email, role: v.role });
        if (r.sent) toast(`Invitation sent to ${r.email}.`);
        else await dialog({ title: 'Invitation created', confirm: 'Done', esc, body: `<p>No email was sent (no email service in this environment). Send this link to ${esc(r.email)}; it works only for that address, once, for 7 days:</p><pre>${esc(r.link)}</pre>` });
        reload();
      } catch (e) { fail(e); }
    };
    document.getElementById('invite')?.addEventListener('click', () => void invite());
    el.querySelectorAll<HTMLButtonElement>('[data-resend]').forEach(b => b.onclick = () => void invite(b.dataset.resend, b.dataset.roleOf));
    el.querySelectorAll<HTMLSelectElement>('[data-role]').forEach(s => s.onchange = async () => {
      const m = o.members.find((x: any) => x.id === s.dataset.role);
      if (!(await confirmDialog(ui, 'Change role?', `${esc(m.email)} becomes <b>${ROLE_LABEL[s.value]}</b>.`, 'Change role', false))) { s.value = m.role; return; }
      try { await api('PUT', `/me/org/members/${s.dataset.role}`, { role: s.value }); toast('Role changed.'); reload(); } catch (e) { s.value = m.role; fail(e); }
    });
    el.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach(b => b.onclick = async () => {
      if (!(await confirmDialog(ui, 'Remove member?', `${esc(b.dataset.email)} immediately loses access to this organization's sites, keys and billing. The person's own account is not affected.`, 'Remove member'))) return;
      try { await api('DELETE', `/me/org/members/${b.dataset.remove}`); toast('Member removed.'); reload(); } catch (e) { fail(e); }
    });
    el.querySelectorAll<HTMLButtonElement>('[data-reset2fa]').forEach(b => b.onclick = async () => {
      if (!(await confirmDialog(ui, 'Reset two-factor authentication?', `For someone who lost their phone and their recovery codes. ${esc(b.dataset.email)} is logged out everywhere and must set up an authenticator app again at their next login. Verify the person's identity first, for example by telephone.`, 'Reset 2FA'))) return;
      try { await api('POST', `/me/org/members/${b.dataset.reset2fa}/2fa-reset`); toast('2FA reset. They set it up again at their next login.'); reload(); } catch (e) { fail(e); }
    });
    el.querySelectorAll<HTMLButtonElement>('[data-revoke]').forEach(b => b.onclick = async () => {
      if (!(await confirmDialog(ui, 'Withdraw invitation?', `The link sent to ${esc(b.dataset.email)} stops working.`, 'Withdraw'))) return;
      try { await api('DELETE', `/me/org/invites/${b.dataset.revoke}`); reload(); } catch (e) { fail(e); }
    });
  }

  if (tab === 'sites') {
    const offers = (await api('GET', '/me/share-offers').then(r => r.offers as any[]).catch(() => []));
    el.innerHTML = `
      ${offers.length ? `<div class="card flush">
        <div class="toolbar"><div><h2>Offers sent to your email</h2><p class="small muted">Another organization offered you access to one of its sites. Accepting adds it to <b>this</b> organization (switch organization first to pick another).</p></div></div>
        ${table(`<thead><tr><th>Site</th><th>From</th><th>Access</th><th>Expires</th><th class="actions"></th></tr></thead><tbody>
          ${offers.map(f => `<tr><td><b>${esc(f.domain)}</b></td><td>${esc(f.from)}${f.by ? `<div class="small muted">${esc(f.by)}</div>` : ''}</td><td>${roleBadge(f.role)}</td><td class="muted nowrap">${day(f.expires)}</td>
            <td class="actions">${may('org.edit') ? `<button class="primary" data-offer-accept="${esc(f.id)}">Accept</button>` : ''} <button data-offer-decline="${esc(f.id)}">Decline</button></td></tr>`).join('')}</tbody>`)}
      </div>` : ''}
      <div class="card flush">
        <div class="toolbar"><div><h2>Shared with this organization</h2><p class="small muted">Sites other organizations let you work on. Their owners keep the domain, its verification and its billing.</p></div></div>
        ${o.sharedWithUs.length ? table(`<thead><tr><th>Site</th><th>Owned by</th><th>Your access</th><th>Since</th><th class="actions"></th></tr></thead><tbody>
          ${o.sharedWithUs.map((s: any) => `<tr><td><a href="/sites/${esc(s.site)}" data-nav><b>${esc(s.domain)}</b></a><div class="small muted">${esc(s.site)}</div></td>
            <td>${esc(s.from.name)}</td><td>${roleBadge(s.role)}</td><td class="muted nowrap">${day(s.since)}</td>
            <td class="actions">${may('org.edit') ? `<button class="danger" data-drop="${esc(s.site)}" data-domain="${esc(s.domain)}">Remove</button>` : ''}</td></tr>`).join('')}</tbody>`)
          : empty('No shared sites', `To work on another organization's site, give its admins this organization's ID: <code>${esc(o.org.id)}</code>, or your email address.`)}
      </div>
      <div class="card flush">
        <div class="toolbar"><div><h2>Shared by this organization</h2><p class="small muted">To share a site, open it and use <b>Sharing</b>. Shares give viewer or developer access to that site only.</p></div></div>
        ${o.sharedByUs.length ? table(`<thead><tr><th>Site</th><th>Shared with</th><th>Access</th><th>Since</th><th class="actions"></th></tr></thead><tbody>
          ${o.sharedByUs.map((s: any) => `<tr><td><a href="/sites/${esc(s.site)}" data-nav><b>${esc(s.domain)}</b></a></td>
            <td>${esc(s.org.name)}<div class="small muted"><code>${esc(s.org.id)}</code></div></td><td>${roleBadge(s.role)}</td><td class="muted nowrap">${day(s.since)}</td>
            <td class="actions">${may('site.manage') ? `<button class="danger" data-unshare="${esc(s.site)}" data-org="${esc(s.org.id)}" data-name="${esc(s.org.name)}" data-domain="${esc(s.domain)}">Stop sharing</button>` : ''}</td></tr>`).join('')}</tbody>`)
          : empty('Nothing shared', 'None of this organization\'s sites is shared with another organization.')}
      </div>`;
    el.querySelectorAll<HTMLButtonElement>('[data-offer-accept]').forEach(b => b.onclick = async () => {
      try { await api('POST', `/me/share-offers/${b.dataset.offerAccept}/accept`); toast('Shared site added.'); reload(); } catch (e) { fail(e); }
    });
    el.querySelectorAll<HTMLButtonElement>('[data-offer-decline]').forEach(b => b.onclick = async () => {
      try { await api('POST', `/me/share-offers/${b.dataset.offerDecline}/decline`); reload(); } catch (e) { fail(e); }
    });
    el.querySelectorAll<HTMLButtonElement>('[data-drop]').forEach(b => b.onclick = async () => {
      if (!(await confirmDialog(ui, 'Remove shared site?', `This organization loses access to ${esc(b.dataset.domain)}. Its owners can share it again.`, 'Remove'))) return;
      try { await api('DELETE', `/me/org/shared/${b.dataset.drop}`); reload(); } catch (e) { fail(e); }
    });
    el.querySelectorAll<HTMLButtonElement>('[data-unshare]').forEach(b => b.onclick = async () => {
      if (!(await confirmDialog(ui, 'Stop sharing?', `${esc(b.dataset.name)} immediately loses access to ${esc(b.dataset.domain)}.`, 'Stop sharing'))) return;
      try { await api('DELETE', `/me/sites/${b.dataset.unshare}/shares/${b.dataset.org}`); reload(); } catch (e) { fail(e); }
    });
  }

  if (tab === 'api-keys') {
    el.innerHTML = `
      <div class="card flush">
        <div class="toolbar"><div><h2>API keys</h2><p class="small muted">Every key of this organization's sites. A key works on its own site only:
          <b>read</b> keys list jobs and results, <b>jobs</b> keys also create, pause and cancel jobs. Create keys on each site's page.</p></div></div>
        ${o.apiKeys.length ? table(`<thead><tr><th>Name</th><th>Key</th><th>Site</th><th>Access</th><th>Created by</th><th>Last used</th><th class="actions"></th></tr></thead><tbody>
          ${o.apiKeys.map((k: any) => `<tr><td><b>${esc(k.label)}</b><div class="small muted">${day(k.created)}</div></td><td><code>${esc(k.prefix)}…</code></td>
            <td><a href="/sites/${esc(k.site)}" data-nav>${esc(k.domain)}</a></td><td><span class="role role-${k.role === 'read' ? 'viewer' : 'developer'}">${k.role === 'read' ? 'Read' : 'Jobs'}</span></td>
            <td class="muted">${esc(k.createdBy ?? '—')}</td><td class="muted nowrap">${ago(k.lastUsed)}</td>
            <td class="actions">${may('keys.manage') ? `<button class="danger" data-revoke-key="${esc(k.prefix)}" data-site="${esc(k.site)}" data-label="${esc(k.label)}">Revoke</button>` : ''}</td></tr>`).join('')}</tbody>`)
          : empty('No API keys', may('keys.manage') || may('site.manage') ? 'Create one on a site\'s page, for scripts and CI.' : 'Your role can\'t see or manage API keys.')}
      </div>`;
    el.querySelectorAll<HTMLButtonElement>('[data-revoke-key]').forEach(b => b.onclick = async () => {
      if (!(await confirmDialog(ui, 'Revoke API key?', `Scripts using “${esc(b.dataset.label)}” stop working immediately.`, 'Revoke key'))) return;
      try { await api('DELETE', `/me/sites/${b.dataset.site}/api-keys/${b.dataset.revokeKey}`); reload(); } catch (e) { fail(e); }
    });
  }

  if (tab === 'audit') {
    el.innerHTML = `
      <div class="card flush">
        <div class="toolbar"><div><h2>Audit log</h2><p class="small muted">Actions of members in this organization. The country is derived from the request, and IP addresses are not stored.</p></div>
          <a class="button" href="/api/me/org/audit.csv" download>Export CSV</a></div>
        ${table('<thead><tr><th>Time</th><th>Member</th><th>Action</th><th>Target</th><th>Detail</th><th>Country</th></tr></thead><tbody id="audit-rows"></tbody>')}
        <div class="pad" id="audit-more"></div>
      </div>`;
    const load = async (before?: number) => {
      const r = await api('GET', `/me/org/audit?limit=50${before ? `&before=${before}` : ''}`);
      document.getElementById('audit-rows')!.insertAdjacentHTML('beforeend', r.entries.map((e: any) => `<tr>
        <td class="nowrap" title="${esc(new Date(e.at).toISOString())}">${esc(new Date(e.at).toLocaleString())}</td><td>${esc(e.actor ?? 'PageWatt')}</td>
        <td>${esc(ACTION_LABEL[e.action] ?? e.action)}<div class="small muted"><code>${esc(e.action)}</code></div></td>
        <td>${esc(e.target ?? '')}</td><td class="muted small">${esc(e.detail ?? '')}</td><td>${esc(e.country ?? '—')}</td></tr>`).join('')
        || (before ? '' : `<tr><td colspan="6">${empty('No entries yet', 'Changes to members, sites, keys and billing appear here.')}</td></tr>`));
      const more = document.getElementById('audit-more')!;
      more.innerHTML = r.more ? '<button id="audit-next">Load older entries</button>' : '';
      document.getElementById('audit-next')?.addEventListener('click', () => void load(r.entries[r.entries.length - 1].id).catch(fail));
    };
    await load();
  }

  if (tab === 'security') {
    const s = (await api('GET', '/me/sessions')).sessions as any[];
    el.innerHTML = `
      <div class="card flush">
        <div class="toolbar"><div><h2>Your sessions</h2><p class="small muted">Where you are logged in to PageWatt (all your organizations). Sessions last 30 days.</p></div>
          <div>${s.length > 1 ? '<button class="danger" id="others">Log out other devices</button> ' : ''}<button class="danger" id="everywhere">Log out everywhere and remove local data</button></div></div>
        ${table(`<thead><tr><th>Device</th><th>Country</th><th>Started</th><th>Last active</th><th class="actions"></th></tr></thead><tbody>
          ${s.map(x => `<tr><td><b>${esc(x.device ?? 'Unknown device')}</b>${x.current ? ' <span class="tag">This device</span>' : ''}</td><td>${esc(x.country ?? '—')}</td>
            <td class="muted nowrap">${day(x.created)}</td><td class="muted nowrap">${x.current ? 'now' : ago(x.last_seen)}</td>
            <td class="actions">${x.current ? '' : `<button data-end="${esc(x.id)}">Log out</button>`}</td></tr>`).join('')}</tbody>`)}
      </div>
      <div class="card">
        <h2>Two-factor authentication and trusted devices</h2>
        <p class="small muted">Turn on an authenticator app, make recovery codes and forget trusted devices in <a href="/security" data-nav>Account security</a>.
          Owners and admins can require 2FA for every member in <a href="/org/settings" data-nav>Settings</a>. SAML or OIDC single sign-on is not available yet.</p>
      </div>`;
    document.getElementById('others')?.addEventListener('click', async () => {
      if (!(await confirmDialog(ui, 'Log out other devices?', 'All other sessions of your account are ended.', 'Log out others'))) return;
      try { await api('DELETE', '/me/sessions'); toast('Other devices logged out.'); reload(); } catch (e) { fail(e); }
    });
    document.getElementById('everywhere')?.addEventListener('click', async () => {
      if (!(await confirmDialog(ui, 'Log out everywhere?', 'Every session of your account ends, this one too, and everything the dashboard stored in this browser is removed (pagewatt.com/docs/wipe/).', 'Log out and remove'))) return;
      try { await api('DELETE', '/me/sessions'); await api('POST', '/auth/logout'); } catch { /* still remove local data */ }
      await wipeOrigin();
      location.href = '/login';
    });
    el.querySelectorAll<HTMLButtonElement>('[data-end]').forEach(b => b.onclick = async () => {
      try { await api('DELETE', `/me/sessions/${b.dataset.end}`); reload(); } catch (e) { fail(e); }
    });
  }

  if (tab === 'settings') {
    const others = (o.members as any[]).filter(m => m.id !== o.me.id);
    el.innerHTML = `
      <div class="card">
        <h2>General</h2>
        <form class="row" id="rename"><label class="field grow">Organization name<input name="name" value="${esc(o.org.name)}" minlength="2" maxlength="80" required ${may('org.edit') ? '' : 'disabled'}></label>
          ${may('org.edit') ? '<button>Save</button>' : ''}</form>
        <p class="small muted">Organization ID <code>${esc(o.org.id)}</code>: give it to another organization so it can share a site with this one.</p>
      </div>
      <div class="card">
        <h2>New organization</h2>
        <p class="small muted">An organization has its own members, sites, API keys and billing.</p>
        <button id="new-org">Create organization…</button>
      </div>
      ${may('org.edit') ? `<div class="card">
        <h2>Two-factor authentication</h2>
        <p class="small muted">Require every member to use an authenticator app. Members without it are limited to setting it up (after the grace period), and can't turn it off while they are members. You need it on your own account first.</p>
        <form id="policy" class="stack">
          <label class="check"><input type="checkbox" name="require" ${o.security?.require2fa ? 'checked' : ''}> Require two-factor authentication for all members</label>
          <label class="field">Grace period for members who don't have it yet<select name="grace">${[0, 1, 3, 7, 14, 30].map(d => `<option value="${d}" ${d === (o.security?.graceDays ?? 7) ? 'selected' : ''}>${d ? `${d} day${d > 1 ? 's' : ''}` : 'None: at once'}</option>`).join('')}</select></label>
          <div><button>Save</button></div>
        </form>
        <p class="small muted">${(o.members as any[]).filter(m => !m.twoFactor).length} of ${o.members.length} members don't have 2FA yet (see <a href="/org/members" data-nav>Members</a>).</p>
      </div>` : ''}
      <div class="card danger-zone">
        <h2>Danger zone</h2>
        ${may('owners.manage') ? `<div class="danger-row"><div><b>Transfer ownership</b><p class="small muted">Make another member an owner. You become an admin.</p></div>
          ${others.length ? '<button class="danger" id="transfer">Transfer…</button>' : '<span class="small muted">Invite a member first.</span>'}</div>` : ''}
        <div class="danger-row"><div><b>Leave this organization</b><p class="small muted">You lose access to its sites, keys and billing. The last owner can't leave.</p></div>
          <button class="danger" id="leave">Leave…</button></div>
        ${may('owners.manage') && !o.org.personal ? `<div class="danger-row"><div><b>Delete this organization</b><p class="small muted">Its sites stop immediately, open orders and market bids are cancelled, and members lose access. An owner can restore it for 30 days under Account security, after which it is erased. Financial records are kept for accounting under an anonymous id.</p></div>
          <button class="danger" id="delete-org">Delete…</button></div>` : ''}
      </div>`;
    document.getElementById('policy')?.addEventListener('submit', async e => {
      e.preventDefault();
      const f = e.target as HTMLFormElement;
      const require = (f.elements.namedItem('require') as HTMLInputElement).checked, graceDays = Number((f.elements.namedItem('grace') as HTMLSelectElement).value);
      try { await api('PUT', '/me/org/2fa', { require, graceDays }); toast(require ? 'Two-factor authentication is now required.' : 'Two-factor authentication is no longer required.'); reload(); } catch (x) { fail(x); }
    });
    document.getElementById('delete-org')?.addEventListener('click', async () => {
      try {
        const plan = await api('GET', '/me/org/deletion');
        if (plan.blockers.length) {
          await dialog({ title: "This organization can't be deleted yet", confirm: 'OK', esc, body: `<p>Resolve these first:</p><ul class="blockers">${plan.blockers.map((b: any) => `<li><b>${esc(b.what)}</b><br><span class="small muted">${esc(b.fix)}</span></li>`).join('')}</ul>` });
          return;
        }
        const me = await api('GET', '/me/security');
        const v = await dialog({
          title: `Delete ${o.org.name}?`, confirm: 'Delete organization', danger: true, esc,
          body: `<p>Its sites stop now and every member loses access. Restorable for ${plan.graceDays} days, then erased. <a href="/api/me/account/export" download>Download your data</a> first if you need it.</p>
            <label class="field">Type the organization's name (<b>${esc(o.org.name)}</b>) to confirm<input name="confirm" required autocomplete="off"></label>
            ${me.enabled ? '<label class="field">Code from your authenticator app<input name="code" inputmode="numeric" autocomplete="one-time-code" required></label>' : ''}`
        });
        if (!v) return;
        await api('POST', '/me/org/delete', v);
        toast('Organization scheduled for deletion.');
        location.href = '/security';
      } catch (x) { fail(x); }
    });
    document.getElementById('rename')!.onsubmit = async e => {
      e.preventDefault();
      try { await api('PUT', '/me/org', { name: ((e.target as HTMLFormElement).elements.namedItem('name') as HTMLInputElement).value }); toast('Saved.'); ui.go('/org/settings'); } catch (x) { fail(x); }
    };
    document.getElementById('new-org')!.onclick = () => void createOrg(ui);
    document.getElementById('transfer')?.addEventListener('click', async () => {
      const v = await dialog({
        title: 'Transfer ownership', confirm: 'Transfer ownership', danger: true, esc,
        body: `<label class="field">New owner<select name="member" required>${others.map(m => `<option value="${esc(m.id)}">${esc(m.email)} (${ROLE_LABEL[m.role]})</option>`).join('')}</select></label>
          <p class="small muted">They become an owner; you stay as an admin. Only an owner can make you owner again.</p>`
      });
      if (!v) return;
      try { await api('POST', '/me/org/transfer', { member: v.member }); toast('Ownership transferred.'); ui.go('/org/members'); } catch (x) { fail(x); }
    });
    document.getElementById('leave')!.onclick = async () => {
      if (!(await confirmDialog(ui, `Leave ${esc(o.org.name)}?`, 'You immediately lose access. To return, you must be invited by an admin or owner.', 'Leave organization'))) return;
      try { await api('POST', '/me/org/leave'); toast('You left the organization.'); ui.go('/'); } catch (x) { fail(x); }
    };
  }
}
