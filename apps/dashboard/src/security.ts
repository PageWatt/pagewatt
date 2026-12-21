// Account security (/security): two-factor authentication with an authenticator app, recovery codes,
// trusted devices, organizations scheduled for deletion, "Download my data" and deleting the account.
// Also the second login step (/login#2fa). Every rule is enforced by the platform (security.ts, deletion.ts).

import type { Ui } from './buy.ts';
import { dialog, toast } from './org.ts';
import { qrSvg } from './qr.ts';

const day = (t: number | null | undefined) => (t ? new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');

/** Recovery codes, with copy and download buttons. Shown once. */
function codesHtml(ui: Ui, codes: string[]) {
  return `<div class="notice"><b>Save these recovery codes now.</b> Each code can be used once to log in if your phone is lost. The codes are not displayed again.</div>
    <pre class="codes" id="codes">${codes.map(c => ui.esc(c)).join('\n')}</pre>
    <div class="row"><button id="codes-copy">Copy</button><button id="codes-dl">Download .txt</button></div>`;
}
function bindCodes(codes: string[]) {
  const text = `PageWatt recovery codes (each works once)\n\n${codes.join('\n')}\n`;
  document.getElementById('codes-copy')!.onclick = async () => { await navigator.clipboard.writeText(text); toast('Recovery codes copied.'); };
  document.getElementById('codes-dl')!.onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = 'pagewatt-recovery-codes.txt';
    a.click();
    URL.revokeObjectURL(a.href);
  };
}

/** A code field for dialogs. */
const codeField = (label = 'Code from your authenticator app (or a recovery code)') =>
  `<label class="field">${label}<input name="code" inputmode="numeric" autocomplete="one-time-code" required minlength="6" maxlength="14" spellcheck="false"></label>`;

export async function securityPage(ui: Ui, me: { email: string; name?: string | null; restricted?: string | null; graceUntil?: number | null }) {
  const { app, api, esc } = ui;
  const [s, deleted] = await Promise.all([api('GET', '/me/security'), api('GET', '/me/account/deleted-orgs').then(r => r.orgs as any[]).catch(() => [])]);
  const fail = (e: unknown) => toast((e as Error).message, 'error');
  const reload = () => void securityPage(ui, me);
  app.innerHTML = `
    <div class="page-head"><div class="crumbs">Account</div><h1>Your account</h1>
      <p class="muted">${esc(me.email)}. These settings follow you in every organization.</p></div>
    ${s.restricted === 'enroll' ? `<div class="error"><b>Two-factor authentication required.</b> ${s.requiredBy.length ? `${s.requiredBy.map((o: any) => `"${esc(o.name)}"`).join(', ')} requires it for every member.` : 'An owner of your organization reset it.'} The rest of the dashboard is locked until it has been set up below.</div>`
      : !s.enabled && s.requiredBy.length ? `<div class="notice">${s.requiredBy.map((o: any) => `"${esc(o.name)}"`).join(', ')} requires two-factor authentication. Set it up before ${day(Math.min(...s.requiredBy.map((o: any) => o.graceUntil)))}.</div>` : ''}
    ${s.restricted === 'enroll' ? '' : `<div class="card">
      <h2>Name</h2>
      <p class="small muted">Shown at the top of the dashboard and in its greeting, instead of your email. Members of your organizations still see your email.</p>
      <form class="row" id="name-form"><input type="text" name="name" class="w-name" maxlength="40" placeholder="e.g. Ada" value="${esc(me.name ?? '')}" autocomplete="nickname" aria-label="Your name"> <button>Save</button></form>
    </div>`}
    <div class="card">
      <div class="toolbar"><div><h2>Two-factor authentication</h2>
        <p class="small muted">After your email link, GitHub or Google, PageWatt also asks for a 6-digit code from an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, 1Password, Authy, Aegis…).</p></div>
        <span class="tag">${s.enabled ? 'On' : 'Off'}</span></div>
      <div id="tfa"></div>
    </div>
    ${s.enabled ? `<div class="card flush">
      <div class="toolbar"><div><h2>Trusted devices</h2><p class="small muted">Devices on which "Trust this device for 30 days" was selected, where the code is not requested. Remove devices that have been lost or are shared.</p></div>
        ${s.trusted.length ? '<button class="danger" id="forget-all">Forget all</button>' : ''}</div>
      ${s.trusted.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>Device</th><th>Country</th><th>Trusted since</th><th>Until</th><th class="actions"></th></tr></thead><tbody>
        ${s.trusted.map((t: any) => `<tr><td><b>${esc(t.device ?? 'Unknown device')}</b></td><td>${esc(t.country ?? '—')}</td><td class="muted nowrap">${day(t.created)}</td><td class="muted nowrap">${day(t.expires)}</td>
          <td class="actions"><button data-forget="${esc(t.id)}">Forget</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="small muted pad">No trusted device.</p>'}
    </div>` : ''}
    <div class="card"><h2>Sessions</h2><p class="small muted">Where you are logged in, and "Log out other devices": <a href="/org/security" data-nav>Sessions</a>.</p></div>
    ${deleted.length ? `<div class="card"><h2>Organizations scheduled for deletion</h2>
      <p class="small muted">The organizations below are erased on the date shown unless an owner restores them.</p>
      ${deleted.map(o => `<div class="danger-row"><div><b>${esc(o.name)}</b><p class="small muted">Erased after ${day(o.purgeAfter)}</p></div><button data-restore="${esc(o.id)}">Restore</button></div>`).join('')}</div>` : ''}
    <div class="card"><h2>Your data</h2>
      <p class="small muted">The data stored about your account and organizations (sites, jobs, financial records and, if your role permits, the audit log), as a JSON file.</p>
      <a class="button" href="/api/me/account/export" download>Download my data</a></div>
    <div class="card danger-zone"><h2>Danger zone</h2>
      <div class="danger-row"><div><b>Delete my account</b><p class="small muted">You leave every organization. Your personal organization is deleted. The account can be restored by logging in within 30 days, after which it is erased.</p></div>
        <button class="danger" id="delete-account">Delete account…</button></div></div>`;

  const nameForm = document.getElementById('name-form') as HTMLFormElement | null;
  if (nameForm) nameForm.onsubmit = async e => {
    e.preventDefault();
    try {
      const r = await api('PUT', '/me/name', { name: (nameForm.elements.namedItem('name') as HTMLInputElement).value });
      me.name = r.name;
      const top = document.querySelector('.who-email');
      if (top) top.textContent = r.name || me.email;
      toast(r.name ? `Saved: the dashboard calls you ${r.name}.` : 'Name removed: the dashboard shows your email.');
    } catch (err) { fail(err); }
  };
  const tfa = document.getElementById('tfa')!;
  if (!s.available) tfa.innerHTML = '<p class="small muted">Not available on this platform yet.</p>';
  else if (!s.enabled) {
    tfa.innerHTML = '<button class="primary" id="setup">Set up an authenticator app</button>';
    document.getElementById('setup')!.onclick = async () => {
      try {
        const r = await api('POST', '/me/security/2fa/setup');
        tfa.innerHTML = `
          <ol class="setup-steps">
            <li>Open your authenticator app and add an account (often a <b>+</b> button).</li>
            <li>Scan this QR code. No camera? Type the key instead.
              <div class="qr">${qrSvg(r.uri, 200)}</div>
              <p class="small">Key: <code id="key">${esc(r.secret.replace(/(.{4})/g, '$1 ').trim())}</code> <button class="link" id="key-copy">Copy</button>
              <span class="muted">(time-based, 6 digits, 30 seconds)</span></p></li>
            <li>Type the 6-digit code the app shows:
              <form class="row" id="confirm"><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required aria-label="6-digit code">
              <button class="primary">Turn on</button></form></li>
          </ol>`;
        document.getElementById('key-copy')!.onclick = async () => { await navigator.clipboard.writeText(r.secret); toast('Key copied.'); };
        document.getElementById('confirm')!.onsubmit = async e => {
          e.preventDefault();
          const code = ((e.target as HTMLFormElement).elements.namedItem('code') as HTMLInputElement).value;
          try {
            const on = await api('POST', '/me/security/2fa/enable', { code });
            tfa.innerHTML = `<div class="notice">Two-factor authentication is on.</div>${codesHtml(ui, on.recoveryCodes)}<p><button id="done">I saved my codes</button></p>`;
            bindCodes(on.recoveryCodes);
            document.getElementById('done')!.onclick = () => { if (me.restricted) ui.go('/'); else reload(); };
          } catch (x) { fail(x); }
        };
      } catch (x) { fail(x); }
    };
  } else {
    tfa.innerHTML = `<p class="small">Recovery codes left: <b>${s.recoveryLeft}</b>${s.recoveryLeft <= 3 ? ' <span class="muted">(make new ones soon)</span>' : ''}</p>
      <div class="row"><button id="regen">New recovery codes…</button>${s.requiredBy.length ? '' : '<button class="danger" id="disable">Turn off…</button>'}</div>
      ${s.requiredBy.length ? `<p class="small muted">Can't be turned off: ${s.requiredBy.map((o: any) => `"${esc(o.name)}"`).join(', ')} requires it.</p>` : ''}<div id="new-codes"></div>`;
    document.getElementById('regen')!.onclick = async () => {
      const v = await dialog({ title: 'New recovery codes', confirm: 'Make new codes', esc, body: `<p>Your old codes stop working.</p>${codeField('Code from your authenticator app')}` });
      if (!v) return;
      try { const r = await api('POST', '/me/security/recovery-codes', v); document.getElementById('new-codes')!.innerHTML = codesHtml(ui, r.recoveryCodes); bindCodes(r.recoveryCodes); } catch (x) { fail(x); }
    };
    document.getElementById('disable')?.addEventListener('click', async () => {
      const v = await dialog({ title: 'Turn off two-factor authentication?', confirm: 'Turn off', danger: true, esc, body: `<p>Logging in will only need your email link, GitHub or Google.</p>${codeField()}` });
      if (!v) return;
      try { await api('POST', '/me/security/2fa/disable', v); toast('Two-factor authentication is off.'); reload(); } catch (x) { fail(x); }
    });
  }

  document.getElementById('forget-all')?.addEventListener('click', async () => { try { await api('DELETE', '/me/security/trusted'); reload(); } catch (x) { fail(x); } });
  app.querySelectorAll<HTMLButtonElement>('[data-forget]').forEach(b => b.onclick = async () => { try { await api('DELETE', `/me/security/trusted/${b.dataset.forget}`); reload(); } catch (x) { fail(x); } });
  app.querySelectorAll<HTMLButtonElement>('[data-restore]').forEach(b => b.onclick = async () => {
    try { await api('POST', `/me/account/deleted-orgs/${b.dataset.restore}/restore`); toast('Organization restored. Its sites run again; cancelled orders stay cancelled.'); reload(); } catch (x) { fail(x); }
  });
  document.getElementById('delete-account')!.onclick = async () => {
    const plan = await api('GET', '/me/account/deletion').catch(e => { fail(e); return null; });
    if (!plan) return;
    if (plan.blockers.length) {
      await dialog({ title: "Your account can't be deleted yet", confirm: 'OK', esc, body: blockersHtml(ui, plan.blockers) });
      return;
    }
    const v = await dialog({
      title: 'Delete your account?', confirm: 'Delete my account', danger: true, esc,
      body: `<ul>${plan.delete.map((o: any) => `<li>Deleted with it: <b>${esc(o.name)}</b> (sites stop now)</li>`).join('')}
        ${plan.leave.map((o: any) => `<li>You leave <b>${esc(o.name)}</b></li>`).join('')}</ul>
        <p class="small muted">Log in again within ${plan.graceDays} days to undo. After that, your email, sessions and 2FA are erased; money records stay for accounting under an anonymous id. <a href="https://pagewatt.com/privacy" target="_blank" rel="noopener">What is kept</a>.</p>
        <label class="field">Type your email address to confirm<input name="confirm" required autocomplete="off"></label>
        ${s.enabled ? codeField() : ''}`
    });
    if (!v) return;
    try { await api('POST', '/me/account/delete', v); location.href = '/login#error=' + encodeURIComponent('Your account is scheduled for deletion. Log in within 30 days to restore it.'); }
    catch (x) { fail(x); }
  };
}

export function blockersHtml(ui: Ui, blockers: Array<{ what: string; fix: string; org?: string }>) {
  return `<p>Resolve these first:</p><ul class="blockers">${blockers.map(b => `<li><b>${b.org ? `${ui.esc(b.org)}: ` : ''}${ui.esc(b.what)}</b><br><span class="small muted">${ui.esc(b.fix)}</span></li>`).join('')}</ul>`;
}

/** Second login step: a 6-digit code or a recovery code. */
export async function twoFactorLogin(ui: Ui, done: () => void) {
  const { app, api, esc } = ui;
  const p = await api('GET', '/auth/2fa').catch(() => null);
  if (!p) { history.replaceState(null, '', '/login#error=' + encodeURIComponent('This login step expired. Log in again.')); return done(); }
  app.innerHTML = `<div class="card login">
    <h1>Two-factor authentication</h1>
    <p class="muted">${esc(p.email)}: type the 6-digit code from your authenticator app.</p>
    <form id="tfa-form">
      <label class="field">Code<input name="code" inputmode="numeric" autocomplete="one-time-code" required minlength="6" maxlength="14" autofocus spellcheck="false"></label>
      <label class="check"><input type="checkbox" name="trust"> Trust this device for 30 days</label>
      <button class="primary">Continue</button>
    </form><div id="tfa-msg"></div>
    <p class="small muted">Lost your phone? Type one of your recovery codes instead (like <code>k7qm-2xfp-9c</code>). No codes left: ask an owner of your organization to reset your two-factor authentication, or the platform admin if you are the only owner.</p>
  </div>`;
  const form = document.getElementById('tfa-form') as HTMLFormElement;
  form.onsubmit = async e => {
    e.preventDefault();
    const btn = form.querySelector('button')!;
    btn.disabled = true;
    try {
      const r = await api('POST', '/auth/2fa', { code: (form.elements.namedItem('code') as HTMLInputElement).value, trust: (form.elements.namedItem('trust') as HTMLInputElement).checked });
      if (r.recoveryLeft <= 3) toast(`${r.recoveryLeft} recovery code${r.recoveryLeft === 1 ? '' : 's'} left: make new ones in Account security.`);
      history.replaceState(null, '', r.restored ? '/#restored' : '/');
      done();
    } catch (x) {
      document.getElementById('tfa-msg')!.innerHTML = `<div class="error">${esc((x as Error).message)}</div>`;
      btn.disabled = false;
    }
  };
}
