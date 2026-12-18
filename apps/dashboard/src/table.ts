// Paginated tables with CSV export: pagedTable() returns the HTML; one document listener handles the
// buttons. Rows are HTML strings (already escaped by the caller); the CSV gets the plain values.

const PAGE = 10;
interface Data { head: string[]; rows: string[][]; csv: Array<Array<string | number>>; file: string; page: number }
const tables = new Map<string, Data>();

function body(id: string): string {
  const t = tables.get(id)!;
  const pages = Math.max(1, Math.ceil(t.rows.length / PAGE));
  t.page = Math.min(Math.max(0, t.page), pages - 1);
  const slice = t.rows.slice(t.page * PAGE, t.page * PAGE + PAGE);
  return `<div class="table-scroll"><table><tr>${t.head.map(h => `<th>${h}</th>`).join('')}</tr>${slice.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</table></div>
    <div class="pager"><span class="muted small">${t.rows.length ? `${t.page * PAGE + 1}–${t.page * PAGE + slice.length} of ${t.rows.length}` : 'Nothing yet'}</span>
      <span class="row">${pages > 1 ? `<button type="button" class="small" data-page="${id}:-1" ${t.page === 0 ? 'disabled' : ''}>Previous</button><button type="button" class="small" data-page="${id}:1" ${t.page >= pages - 1 ? 'disabled' : ''}>Next</button>` : ''}
      <button type="button" class="small" data-csv="${id}">Export CSV</button></span></div>`;
}

/** A table of at most 10 rows per page, with Previous/Next and "Export CSV". `id` must be unique on the page. */
export function pagedTable(id: string, head: string[], rows: string[][], csv: Array<Array<string | number>>, file: string): string {
  tables.set(id, { head, rows, csv, file, page: 0 });
  return `<div class="paged" id="paged-${id}">${body(id)}</div>`;
}

const cell = (v: string | number) => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

document.addEventListener('click', e => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-page], [data-csv]');
  if (!b) return;
  if (b.dataset.csv) {
    const t = tables.get(b.dataset.csv); if (!t) return;
    const text = [t.head.map(h => h.replace(/<[^>]+>/g, '')), ...t.csv].map(r => r.map(cell).join(',')).join('\n');
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type: 'text/csv' })), download: t.file });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return;
  }
  const [id, step] = b.dataset.page!.split(':');
  const t = tables.get(id!); if (!t) return;
  t.page += Number(step);
  document.getElementById(`paged-${id}`)!.innerHTML = body(id!);
});
