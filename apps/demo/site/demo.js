// Demo only (demo.pagewatt.com): every visit starts fresh, and a live panel shows what the visitor's
// browser does. Loaded with defer just before runner.js, so it runs first.
//
// 1. A new visit (arriving from another site, typing the address, or reloading) forgets the PageWatt
//    choice stored for this site, so the consent popup appears again. Moving between this site's pages
//    keeps the choice. Only the runner's consent keys are removed (pagewatt:consent, pagewatt:since).
// 2. The panel (#pw-live) reads PageWatt.state() and the runner's task counter once a second, and
//    /v1/sites/<site>/info once, to say where lent compute goes.

(() => {
  const me = document.currentScript;
  const api = me.dataset.api, site = me.dataset.site;
  const ls = {
    get: k => { try { return localStorage.getItem(k); } catch { return null; } },
    del: k => { try { localStorage.removeItem(k); } catch { /* blocked */ } }
  };
  const ss = {
    get: k => { try { return sessionStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { sessionStorage.setItem(k, v); } catch { /* blocked */ } }
  };
  const doneNow = () => Number(ls.get('pagewatt:done')) || 0;

  let internal = false;
  try { internal = new URL(document.referrer).origin === location.origin; } catch { /* no referrer */ }
  const nav = performance.getEntriesByType('navigation')[0];
  if (nav?.type === 'reload' || !internal || !ss.get('demo:visit')) {
    ls.del('pagewatt:consent');
    ls.del('pagewatt:since');
    ss.set('demo:visit', '1');
    ss.set('demo:base', String(doneNow()));
    ss.set('demo:secs', '0');
  }

  const mobile = navigator.userAgentData?.mobile ?? /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent);
  let where = '', noWork = false;

  fetch(`${api}/v1/sites/${encodeURIComponent(site)}/info`, { credentials: 'omit' }).then(r => r.json()).then(info => {
    const own = (info.jobs ?? []).filter(j => j.done < j.tasks);
    const market = (info.elsewhere ?? []).some(e => e.kind === 'market');
    if (own.length) {
      const j = own[0];
      where = `Lent compute builds this site's search index (${j.done} of ${j.tasks} passages done).`;
    } else if (market) {
      where = 'The fables index is complete, so lent compute runs paid jobs from the PageWatt market (today: a search index for another public site).';
    } else noWork = true;
    render();
  }).catch(() => {});

  const esc = s => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
  const secs = () => Number(ss.get('demo:secs')) || 0;
  const done = () => Math.max(0, doneNow() - (Number(ss.get('demo:base')) || 0));
  const time = s => s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;

  function render() {
    const el = document.getElementById('pw-live');
    if (!el) return;
    const pw = window.PageWatt, st = pw?.state();
    const consent = ls.get('pagewatt:consent') ?? '';
    let dot = '', head, detail = '', button = '';
    const count = `${done()} tasks done this visit · ${time(secs())} active`;
    if (mobile) {
      head = 'Lending is off on phones and tablets.';
      detail = 'Open this page on a computer to try it. Search works everywhere.';
    } else if (st?.lending) {
      button = '<button type="button" data-pw="stop">Stop lending</button>';
      if (st.mode === 'active') { dot = 'on'; head = 'Your browser is working.'; }
      else if (st.mode === 'paused') head = 'Paused.';
      else head = 'Lending: resting between tasks (or waiting for work).';
      detail = count;
    } else if (consent.startsWith('no:')) {
      head = 'Not lending: nothing runs on your computer.';
      detail = done() ? count : '';
      button = '<button type="button" data-pw="ask" class="primary">Lend compute</button>';
    } else if (noWork) {
      head = 'Nothing to compute right now.';
      detail = 'The fables index is complete and no buyer needs work at the moment. Search still works.';
    } else {
      head = 'Nothing runs until you choose in the PageWatt popup.';
    }
    const html = `<p class="live-head"><span class="dot ${dot}"></span><b>${head}</b>${detail ? ` <span>${esc(detail)}</span>` : ''}</p>`
      + (where && !mobile ? `<p class="live-where">${esc(where)}</p>` : '')
      + (button ? `<p class="live-actions">${button}</p>` : '');
    if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  }

  document.addEventListener('click', e => {
    const a = e.target.closest?.('[data-pw]')?.dataset.pw;
    if (a === 'stop') window.PageWatt?.stop();
    // The popup names every kind of work before anything runs: show it again rather than start silently.
    if (a === 'ask') location.reload();
    if (a) setTimeout(render, 50);
  });

  setInterval(() => {
    if (window.PageWatt?.state().mode === 'active' && document.visibilityState === 'visible') ss.set('demo:secs', String(secs() + 1));
    render();
  }, 1000);
  for (const ev of ['ready', 'lend', 'stop', 'status']) document.addEventListener(`pagewatt:${ev}`, render);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render); else render();
})();

// The fable's AI note and tone, computed through the market by readers of other sites and connected computers. Text only, never HTML.
(async () => {
  const e = document.querySelector('[data-fable]');
  const n = e && await fetch('/notes.json').then(r => r.json()).catch(() => null);
  if (!n) return;
  const note = n['fable-notes']?.results[e.dataset.fable], tone = n['fable-tone']?.results[e.dataset.fable]?.[0];
  const parts = [note, tone && `Estimated tone: ${String(tone.label).toLowerCase()} (${Math.round(tone.score * 100)}%).`].filter(Boolean);
  if (!parts.length) return;
  e.textContent = `AI note, possibly wrong: ${parts.join(' ')}`;
  e.hidden = false;
})();
