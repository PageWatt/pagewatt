// Computers: desktop workers (apps/desktop) of this organization. Each one is configured here, not on the
// computer: what work it takes, its GPU share, its hours and conditions; online when it checked in within
// 3 minutes. /computers/connect approves a new one (the worker opened that page with a pairing code).

import type { Ui } from './buy.ts';
import { confirmDialog, dialog, toast, type MeInfo } from './org.ts';

interface Settings {
  private: boolean; exchange: boolean; market: boolean; gpu: number; battery: boolean; idleMinutes: number;
  pauseFullscreen: boolean; hours: [number, number] | null; paused: boolean; creditSite: string | null;
}
interface Computer {
  id: string; label: string; mine: boolean; member: string; created: number; seen: number | null; online: boolean; editable: boolean;
  status: { state?: string; detail?: string; gpu?: string; version?: string; os?: string } | null; settings: Settings;
}

const DOWNLOAD = 'https://pagewatt.com/download/';
const CONNECT = 'pw_connect';

/** Keeps a pairing code across the login redirect. */
export function rememberConnect() {
  const code = new URLSearchParams(location.hash.slice(1)).get('code');
  if (code) sessionStorage.setItem(CONNECT, code);
}
export const pendingConnect = () => sessionStorage.getItem(CONNECT);

export async function connectPage(ui: Ui, me: MeInfo) {
  const { app, api, esc, go } = ui;
  rememberConnect();
  history.replaceState(null, '', '/computers/connect'); // the code does not stay in the address bar
  const code = pendingConnect();
  if (!code) return go('/computers');
  let ask: { label: string; org: { name: string; personal: boolean } };
  try { ask = await api('POST', '/me/fleet/pair/lookup', { code }); }
  catch (e) {
    sessionStorage.removeItem(CONNECT);
    app.innerHTML = `<h1>Connect a computer</h1><div class="error">${esc((e as Error).message)}</div><p><a href="/computers" data-nav>Your computers</a></p>`;
    return;
  }
  const where = ask.org.personal ? 'your personal account' : `<b>${esc(ask.org.name)}</b>`;
  app.innerHTML = `
    <h1>Connect a computer</h1>
    <div class="card">
      <h2>${esc(ask.label)}</h2>
      <p>The PageWatt worker on <b>${esc(ask.label)}</b> asks to work for ${where}.</p>
      <ul class="small muted">
        <li>It works in the background within the limits set on the next page, which cover the GPU share, the hours, and whether it runs while the computer is in use or on battery.</li>
        <li>It takes only work you tick: ${ask.org.personal ? '' : 'your organization\'s private jobs, '}other sites' open jobs (paid in credits) and, if you sell capacity, buyers' open jobs.</li>
        <li>You can pause it or remove it here at any time.</li>
      </ul>
      <p class="small muted">Not you, or not this computer? Close this page: nothing connects without this button.${me.orgs.length > 1 ? ' To connect it to another organization, switch organization at the top first.' : ''}</p>
      <p><button id="connect">Connect ${esc(ask.label)}</button> <a href="/computers" data-nav class="small">Cancel</a></p>
    </div>`;
  document.getElementById('connect')!.onclick = async () => {
    try {
      const r = await api<{ device: string }>('POST', '/me/fleet/pair/approve', { code });
      sessionStorage.removeItem(CONNECT);
      toast(`${ask.label} is connected. It starts within a minute; set its limits below.`);
      go(`/computers#${r.device}`);
    } catch (e) { toast((e as Error).message, 'error'); }
  };
}

/** Asks for a device's new name; null if cancelled or unchanged. */
export async function askName(now: string, note: string, esc: Ui['esc']): Promise<string | null> {
  const r = await dialog({
    title: `Rename ${now}`, esc, confirm: 'Rename',
    body: `<label>Name <input name="label" maxlength="60" required value="${esc(now)}"></label><p class="small muted">${esc(note)} Letters, digits, spaces and . _ - ' ( ).</p>`
  });
  const label = String(r?.label ?? '').trim();
  return label && label !== now ? label : null;
}

export const ago = (t: number | null) => {
  if (!t) return 'never';
  const s = Math.round((Date.now() - t) / 1000);
  return s < 90 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(t).toLocaleDateString();
};

export async function computersPage(ui: Ui) {
  const { app, api, esc } = ui;
  const d = await api<{ computers: Computer[]; sites: Array<{ id: string; domain: string }>; sells: boolean }>('GET', '/me/computers');
  const online = d.computers.filter(c => c.online).length;
  const hours = (n: number) => `${String(n).padStart(2, '0')}:00`;
  const hourOpts = (sel: number) => Array.from({ length: 25 }, (_, h) => `<option value="${h}"${h === sel ? ' selected' : ''}>${hours(h)}</option>`).join('');
  const card = (c: Computer) => {
    const s = c.settings, dis = c.editable ? '' : ' disabled';
    const state = !c.online ? ['off', 'Offline'] : s.paused ? ['warn', 'Paused'] : c.status?.state === 'working' ? ['ok', 'Working'] : ['idle', 'Online, waiting'];
    return `<div class="card computer" id="${esc(c.id)}" data-id="${esc(c.id)}">
      <div class="toolbar"><div>
        <h2><span class="dot-state ${state[0]}" aria-hidden="true"></span> ${esc(c.label)} <span class="tag">${state[1]}</span></h2>
        <p class="small muted">${c.online ? esc(c.status?.detail ?? '') : `Last seen ${ago(c.seen)}`}${c.status?.gpu ? ` · ${esc(c.status.gpu)}` : ''}${c.status?.os ? ` · ${esc(c.status.os)}` : ''}${c.mine ? '' : ` · ${esc(c.member)}'s computer`}</p>
      </div>${c.editable ? `<div class="computer-actions"><button type="button" data-act="rename">Rename…</button><button type="button" data-act="pause">${s.paused ? 'Resume' : 'Pause'}</button></div>` : ''}</div>
      <form class="computer-form">
        <fieldset${dis}><legend>Work it takes</legend>
          <label class="check"><input type="checkbox" name="private"${s.private ? ' checked' : ''}> Your organization's private jobs <span class="muted small">(first, when there are any)</span></label>
          <label class="check"><input type="checkbox" name="exchange"${s.exchange ? ' checked' : ''}> Other sites' open jobs, paid in exchange credits</label>
          <label class="sub small">Credits go to <select name="creditSite"><option value="">your organization's fleet account</option>${d.sites.map(x => `<option value="${esc(x.id)}"${x.id === s.creditSite ? ' selected' : ''}>${esc(x.domain)}</option>`).join('')}</select></label>
          <label class="check"><input type="checkbox" name="market"${s.market ? ' checked' : ''}> Buyers' open jobs on the market${d.sells ? '' : ` <span class="muted small">(only once you <a href="/sell-capacity" data-nav>sell capacity</a>)</span>`}</label>
        </fieldset>
        <fieldset${dis}><legend>How much</legend>
          <label class="gpu">GPU share <input type="range" name="gpu" min="5" max="100" step="5" value="${s.gpu}"> <output>${s.gpu}%</output></label>
          <p class="small muted gpu-note">${gpuNote(s.gpu)}</p>
        </fieldset>
        <fieldset${dis}><legend>When</legend>
          <label class="check">Only after <select name="idleMinutes">${[0, 1, 3, 5, 10, 30].map(m => `<option value="${m}"${m === s.idleMinutes ? ' selected' : ''}>${m === 0 ? 'no wait (also while I use it)' : `${m} min without keyboard or mouse`}</option>`).join('')}</select></label>
          <label class="check"><input type="checkbox" name="pauseFullscreen"${s.pauseFullscreen ? ' checked' : ''}> Pause while a full-screen app, game or presentation runs</label>
          <label class="check"><input type="checkbox" name="battery"${s.battery ? ' checked' : ''}> Also on battery <span class="muted small">(laptops; off: only when plugged in)</span></label>
          <label class="check"><input type="checkbox" name="hoursOn"${s.hours ? ' checked' : ''}> Only between <select name="from">${hourOpts(s.hours?.[0] ?? 22)}</select> and <select name="to">${hourOpts(s.hours?.[1] ?? 7)}</select> <span class="muted small">(the computer's local time)</span></label>
        </fieldset>
        ${c.editable ? `<p class="row"><button>Save</button> <span class="small muted">It applies the change within a minute.</span> <span class="spacer"></span> <button type="button" class="danger" data-act="remove">Remove…</button></p>` : '<p class="small muted">Only its member or a fleet admin changes this computer.</p>'}
      </form>
    </div>`;
  };
  app.innerHTML = `
    <h1>Computers</h1>
    <p class="muted">Computers running the PageWatt desktop worker in the background: no page to keep open. Each one works only within the limits you set here. ${d.computers.length ? `${online} of ${d.computers.length} online.` : ''}</p>
    ${d.computers.map(card).join('') || ''}
    <div class="card">
      <h2>${d.computers.length ? 'Add another computer' : 'Add a computer'}</h2>
      <ol class="small">
        <li><a href="${DOWNLOAD}">Download the PageWatt worker</a> (Windows: one 26 KB file, no install; Linux: one script).</li>
        <li>Run it. Your browser opens a page here: click <b>Connect</b>.</li>
        <li>Set its limits on this page. The icon in the notification area shows its status. Right-click it to pause or quit.</li>
      </ol>
    </div>`;

  app.querySelectorAll<HTMLElement>('.computer').forEach(el => {
    const id = el.dataset.id!;
    const form = el.querySelector('form')!;
    const range = form.elements.namedItem('gpu') as HTMLInputElement;
    range.oninput = () => { el.querySelector('output')!.textContent = `${range.value}%`; el.querySelector('.gpu-note')!.textContent = gpuNote(Number(range.value)); };
    const save = async (b: Partial<Settings>) => {
      try { await api('PUT', `/me/computers/${id}`, b); toast('Saved. The computer applies it within a minute.'); await computersPage(ui); }
      catch (e) { toast((e as Error).message, 'error'); }
    };
    form.onsubmit = e => {
      e.preventDefault();
      const f = form.elements as unknown as Record<string, HTMLInputElement & HTMLSelectElement>;
      void save({
        private: f.private!.checked, exchange: f.exchange!.checked, market: f.market!.checked, gpu: Number(range.value),
        battery: f.battery!.checked, pauseFullscreen: f.pauseFullscreen!.checked, idleMinutes: Number(f.idleMinutes!.value),
        hours: f.hoursOn!.checked ? [Number(f.from!.value), Number(f.to!.value)] : null, creditSite: f.creditSite!.value || null
      });
    };
    el.querySelector<HTMLButtonElement>('[data-act="pause"]')?.addEventListener('click', () => {
      const c = d.computers.find(x => x.id === id)!;
      void save({ paused: !c.settings.paused });
    });
    el.querySelector<HTMLButtonElement>('[data-act="rename"]')?.addEventListener('click', async () => {
      const c = d.computers.find(x => x.id === id)!;
      const label = await askName(c.label, "Shown here and in the worker's menu.", esc);
      if (!label) return;
      try { await api('PUT', `/me/computers/${id}`, { label }); toast(`Renamed to ${label}.`); await computersPage(ui); }
      catch (e) { toast((e as Error).message, 'error'); }
    });
    el.querySelector<HTMLButtonElement>('[data-act="remove"]')?.addEventListener('click', async () => {
      const c = d.computers.find(x => x.id === id)!;
      if (!(await confirmDialog(ui, `Remove ${esc(c.label)}?`, 'The computer stops working for this organization within a minute and has to be connected again before further use. The program itself remains on the computer, where it can be closed or deleted.', 'Remove'))) return;
      try { await api('DELETE', `/me/fleet/devices/${id}`); toast(`${c.label} removed.`); await computersPage(ui); }
      catch (e) { toast((e as Error).message, 'error'); }
    });
  });
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: 'start' });
}

function gpuNote(p: number) {
  return p >= 90 ? 'Works almost all the time. The computer may become warm and the fan loud.'
    : p >= 50 ? `Works ${p}% of the time and rests otherwise. Suitable for desktop computers; laptops may become warm.`
      : `Works ${p}% of the time and rests otherwise, which limits heat and noise.`;
}
