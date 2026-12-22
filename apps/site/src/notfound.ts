// The 404 page: shows the address that was asked for and, when the sitemap has a page whose address is close to it
// (a typing error, an old address), links to that page.

const path = decodeURIComponent(location.pathname);
const shown = document.querySelector<HTMLElement>('[data-path]');
if (shown) shown.textContent = path.length > 80 ? `${path.slice(0, 77)}…` : path;

/** Edit distance between two short strings (insertions, deletions, substitutions). */
function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length]!;
}

const norm = (p: string) => p.toLowerCase().replace(/\/+$/, '').replace(/\.html$/, '').replace(/\/index$/, '');

async function suggest() {
  if (path.length > 120) return;
  const xml = await fetch('/sitemap.xml').then(r => (r.ok ? r.text() : '')).catch(() => '');
  const pages = [...xml.matchAll(/<loc>https?:\/\/[^/<]+([^<]*)<\/loc>/g)].map(m => m[1] || '/');
  const want = norm(path), last = want.split('/').pop() ?? '';
  let best: { page: string; score: number } | null = null;
  for (const page of pages) {
    const p = norm(page);
    if (!p) continue;
    // The whole address, or only its last part (a page that moved to another section keeps its name).
    const score = Math.min(distance(want, p), last ? distance(last, p.split('/').pop() ?? '') + 1 : Infinity);
    if (!best || score < best.score) best = { page, score };
  }
  if (!best || best.score > Math.max(2, Math.floor(want.length / 4))) return;
  const box = document.querySelector<HTMLElement>('[data-suggest]'), link = document.querySelector<HTMLAnchorElement>('[data-suggest-link]');
  if (!box || !link) return;
  link.href = best.page;
  link.textContent = best.page;
  box.hidden = false;
}
void suggest();
