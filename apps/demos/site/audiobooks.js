// audiobooks.pagewatt.com: shows the transcripts that readers' browsers produce, 30 seconds at a time, and searches them.
// Window refs are https://audiobooks.pagewatt.com/b/<book>?c=<chapter>#t=<start>,<end>. Text only, never HTML.
(async () => {
  const clock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const parse = ref => {
    try {
      const u = new URL(ref), t = (u.hash.match(/t=([\d.]+)(?:,([\d.]+))?/) || []);
      return { book: u.pathname.split('/')[2], chapter: Number(u.searchParams.get('c')), start: Number(t[1] || 0), end: Number(t[2] || 0) };
    } catch { return null; }
  };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

  // ---- A book page: transcript under each chapter, timestamps that play from there ----
  const article = document.querySelector('[data-book]');
  if (article) {
    const book = article.dataset.book;
    const windows = await fetch(`/transcripts/${book}.json`).then(r => r.json()).catch(() => ({}));
    const byChapter = new Map();
    for (const [ref, text] of Object.entries(windows)) {
      const w = parse(ref);
      if (!w || typeof text !== 'string' || !text.trim()) continue;
      if (!byChapter.has(w.chapter)) byChapter.set(w.chapter, []);
      byChapter.get(w.chapter).push({ ...w, text: text.trim() });
    }
    let done = 0, total = 0;
    for (const box of document.querySelectorAll('[data-transcript]')) {
      const n = Number(box.dataset.transcript), seconds = Number(box.dataset.seconds) || 0, audio = box.parentElement.querySelector('audio');
      const list = (byChapter.get(n) || []).sort((a, b) => a.start - b.start);
      total += seconds; done += Math.min(seconds, list.reduce((s, w) => s + Math.max(0, (w.end || w.start + 30) - w.start), 0));
      if (!list.length) { box.append(el('p', 'note', 'AI transcript: this chapter is waiting for its turn on the market.')); continue; }
      for (const w of list) {
        const p = el('p'), b = el('button', 'time', clock(w.start));
        b.type = 'button'; b.title = 'Play from here';
        b.onclick = () => { audio.currentTime = w.start; void audio.play(); };
        p.id = `c${n}-t${Math.floor(w.start)}`;
        p.append(b, ' ', w.text);
        box.append(p);
      }
    }
    const progress = document.querySelector(`.note[data-progress]`);
    if (progress) progress.textContent = total ? `AI transcript, written by a small speech recognition model and possibly wrong: ${Math.round(done / total * 100)}% of the recording is transcribed so far.` : '';
    // A link to a moment (#c3-t120): open the chapter there.
    const m = location.hash.match(/^#c(\d+)-t(\d+)$/);
    if (m) {
      const audio = document.querySelector(`audio[data-chapter="${m[1]}"]`), at = Number(m[2]);
      if (audio) {
        (document.getElementById(location.hash.slice(1)) || audio).scrollIntoView({ block: 'center' });
        audio.preload = 'metadata';
        audio.addEventListener('loadedmetadata', () => { audio.currentTime = at; }, { once: true });
      }
    }
  }

  // ---- Search ----
  const results = document.querySelector('[data-results]');
  if (results) {
    const q = new URLSearchParams(location.search).get('q') || '', status = document.querySelector('[data-results-status]');
    const input = document.querySelector('.search input'); if (input) input.value = q;
    const words = q.toLowerCase().split(/\s+/).filter(w => w.length > 1);
    if (!words.length) { status.textContent = 'Type a few words that are read in one of the books.'; return; }
    status.textContent = 'Searching…';
    const [books, notes] = await Promise.all([fetch('/books.json').then(r => r.json()), fetch('/notes.json').then(r => r.json()).catch(() => ({}))]);
    const titles = new Map(books.map(b => [b.slug, b])), all = notes['audiobook-transcripts']?.results || {}, hits = [];
    for (const [ref, text] of Object.entries(all)) {
      if (typeof text !== 'string') continue;
      const low = text.toLowerCase();
      if (!words.every(w => low.includes(w))) continue;
      const w = parse(ref);
      if (w && titles.has(w.book)) hits.push({ ...w, text, exact: low.includes(words.join(' ')) });
    }
    hits.sort((a, b) => Number(b.exact) - Number(a.exact));
    status.textContent = hits.length ? `${hits.length} passage${hits.length > 1 ? 's' : ''} found${hits.length > 100 ? ', the first 100 shown' : ''}.` : 'Nothing found in the parts transcribed so far.';
    for (const h of hits.slice(0, 100)) {
      const b = titles.get(h.book), ch = b.chapters.find(c => c.n === h.chapter), li = el('li'), a = el('a', '', `${b.title}, ${ch ? ch.title : `chapter ${h.chapter}`}, at ${clock(h.start)}`);
      a.href = `/b/${h.book}#c${h.chapter}-t${Math.floor(h.start)}`;
      li.append(a, el('br'), el('small', '', h.text.length > 240 ? `${h.text.slice(0, 240)}…` : h.text));
      results.append(li);
    }
  }
})();
