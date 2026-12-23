// space-images.pagewatt.com and artworks.pagewatt.com: shows the descriptions that readers' browsers write for each
// picture, and searches them with the source's own titles and descriptions. Picture refs are https://<site>/i/<id>.
// Text only, never HTML.
(async () => {
  const SITES = { 'artworks.pagewatt.com': 'artwork-descriptions', 'space-images.pagewatt.com': 'space-image-descriptions' };
  const host = SITES[location.hostname] ? location.hostname : document.querySelector('nav a')?.textContent?.startsWith('Artworks') ? 'artworks.pagewatt.com' : 'space-images.pagewatt.com';
  const REF = `https://${host}/i/`, JOB = SITES[host];
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const notes = () => fetch('/notes.json').then(r => r.json()).then(n => n[JOB]?.results || {}).catch(() => ({}));
  const text = out => typeof out === 'string' ? out.trim() : out && typeof out.text === 'string' ? out.text.trim() : '';

  // A picture page: the AI description, and a smaller preview if the medium size does not exist.
  const img = document.querySelector('.picture img[data-fallback]');
  if (img) img.addEventListener('error', () => { if (img.src !== img.dataset.fallback) img.src = img.dataset.fallback; }, { once: true });
  const note = document.querySelector('[data-picture]');
  if (note) {
    const d = text((await notes())[REF + encodeURIComponent(note.dataset.picture)]);
    note.textContent = d ? `AI description, written by a small vision model and possibly wrong: ${d}` : 'AI description: this image is waiting for its turn on the market.';
  }

  // Search: every word in the title, NASA's description or the AI description.
  const results = document.querySelector('[data-results]');
  if (results) {
    const q = new URLSearchParams(location.search).get('q') || '', status = document.querySelector('[data-results-status]');
    const input = document.querySelector('.search input'); if (input) input.value = q;
    const words = q.toLowerCase().split(/\s+/).filter(w => w.length > 1);
    if (!words.length) { status.textContent = 'Type a few words about what the image shows.'; return; }
    status.textContent = 'Searching…';
    const [pictures, ai] = await Promise.all([fetch('/pictures.json').then(r => r.json()), notes()]);
    const hits = [];
    for (const p of pictures) {
      const d = text(ai[REF + encodeURIComponent(p.id)]), hay = `${p.title} ${p.description} ${d}`.toLowerCase();
      if (!words.every(w => hay.includes(w))) continue;
      // Matches in the title count most, then in the AI description, which says what the image shows.
      const score = words.reduce((s, w) => s + (p.title.toLowerCase().includes(w) ? 3 : 0) + (d.toLowerCase().includes(w) ? 2 : 0) + 1, 0);
      hits.push({ p, score });
    }
    hits.sort((a, b) => b.score - a.score);
    status.textContent = hits.length ? `${hits.length} image${hits.length > 1 ? 's' : ''} found${hits.length > 120 ? ', the first 120 shown' : ''}.` : 'No image found.';
    for (const { p } of hits.slice(0, 120)) {
      const li = el('li'), a = el('a'), im = el('img');
      a.href = `/i/${encodeURIComponent(p.id)}`;
      im.src = p.preview; im.alt = ''; im.loading = 'lazy'; im.width = 160; im.height = 160;
      a.append(im, el('span', '', p.title));
      li.append(a); results.append(li);
    }
  }
})();
