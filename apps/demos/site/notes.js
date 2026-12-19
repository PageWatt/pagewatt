// Shows the results of the site's market jobs (/notes.json) in the page. Text only, never HTML.
(async () => {
  const n = await fetch('/notes.json').then(r => r.json()).catch(() => null);
  if (!n) return;
  const notes = n['poem-notes']?.results ?? {}, tones = n['poem-tone']?.results ?? {}, summaries = n['candle-summaries']?.results ?? {}, questions = n['candle-questions']?.results ?? {};
  const pending = 'AI note: this text is waiting for its turn on the market.';
  const tone = ref => { const t = tones[ref]?.[0]; return t ? String(t.label).toLowerCase() : null; };
  for (const e of document.querySelectorAll('[data-poem]')) {
    const ref = e.dataset.poem, parts = [notes[ref], tone(ref) && `Estimated tone: ${tone(ref)} (${Math.round(tones[ref][0].score * 100)}%).`].filter(Boolean);
    e.textContent = parts.length ? `AI note: ${parts.join(' ')}` : pending;
  }
  for (const e of document.querySelectorAll('[data-part]')) {
    const ref = e.dataset.part, parts = [summaries[ref] && `AI summary: ${summaries[ref]}`, questions[ref] && `AI question on this passage: ${questions[ref]}`].filter(Boolean);
    e.textContent = parts.join(' ') || pending;
  }
  const bar = document.querySelector('[data-tones]'), items = [...document.querySelectorAll('.poems [data-ref]')];
  const names = [...new Set(items.map(li => tone(li.dataset.ref)).filter(Boolean))].sort();
  if (!bar || !names.length) return;
  for (const t of ['', ...names]) {
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('aria-pressed', String(!t));
    b.textContent = t ? `${t} (${items.filter(li => tone(li.dataset.ref) === t).length})` : 'all';
    b.onclick = () => {
      for (const li of items) li.hidden = !!t && tone(li.dataset.ref) !== t;
      for (const x of bar.children) x.setAttribute('aria-pressed', String(x === b));
    };
    bar.append(b);
  }
  bar.hidden = false;
})();
