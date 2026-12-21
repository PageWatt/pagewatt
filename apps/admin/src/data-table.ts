// A table that can be searched, sorted by any column, paged and exported. The CSV holds every row that
// matches the search and filters, in the order shown, with plain values (dates as ISO, seconds as numbers).

export interface Column {
  label: string;
  /** Sorted and exported. Dates are milliseconds, with `date: true`. */
  value: (row: any) => string | number | null;
  /** Shown in the cell: HTML, escaped by the caller. */
  html: (row: any) => string;
  /** Column name in the CSV, when it differs. */
  csv?: string;
  right?: boolean;
  date?: boolean;
}

export const PAGE = 50;

/** Empty values always come last, whichever way the column is sorted. */
export function sortRows<T>(rows: T[], value: (r: T) => string | number | null, desc: boolean): T[] {
  const blank = (v: unknown) => v === null || v === undefined || v === '';
  return [...rows].sort((a, b) => {
    const x = value(a), y = value(b);
    if (blank(x) || blank(y)) return Number(blank(x)) - Number(blank(y));
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'en', { numeric: true, sensitivity: 'base' });
    return desc ? -c : c;
  });
}

/** Names are typed by users: a leading = + - @ would run as a formula in a spreadsheet, so it is quoted with '. */
export function csvOf(cols: Column[], rows: any[]): string {
  const cell = (v: string | number | null) => {
    const s = typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.map(c => cell(c.csv ?? c.label)), ...rows.map(r => cols.map(c => {
    const v = c.value(r);
    return cell(c.date && typeof v === 'number' ? new Date(v).toISOString() : v);
  }))].map(l => l.join(',')).join('\r\n') + '\r\n';
}

export class DataTable {
  rows: any[] = [];
  query = '';
  page = 0;
  only = false;
  private desc = true;
  constructor(private cols: Column[], private sort: string, private file: string) {}

  matching(): any[] {
    const q = this.query.trim().toLowerCase();
    const found = q ? this.rows.filter(r => this.cols.some(c => !c.date && String(c.value(r) ?? '').toLowerCase().includes(q)) || String(r.id ?? '').toLowerCase().includes(q)) : this.rows;
    return sortRows(found, this.cols.find(c => c.label === this.sort)!.value, this.desc);
  }

  render(host: HTMLElement, count: HTMLElement) {
    const all = this.matching(), pages = Math.max(1, Math.ceil(all.length / PAGE));
    this.page = Math.min(this.page, pages - 1);
    const rows = all.slice(this.page * PAGE, (this.page + 1) * PAGE);
    count.textContent = `${all.length} ${all.length === 1 ? 'row' : 'rows'}`;
    const cls = (c: Column) => (c.right ? ' class="r"' : '');
    host.innerHTML = `<div class="table-wrap"><table><thead><tr>${this.cols.map((c, i) => {
      const on = c.label === this.sort;
      return `<th${cls(c)}${on ? ` aria-sort="${this.desc ? 'descending' : 'ascending'}"` : ''}><button type="button" class="sort" data-sort="${i}">${c.label}<span aria-hidden="true">${on ? (this.desc ? '↓' : '↑') : ''}</span></button></th>`;
    }).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${this.cols.map(c => `<td${cls(c)}>${c.html(r)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
      ${rows.length ? '' : '<div class="empty"><b>Nothing to show</b>No row matches the search and filters.</div>'}
      ${pages > 1 ? `<div class="toolbar"><button type="button" data-step="-1" ${this.page ? '' : 'disabled'}>Previous</button><span class="small">Page ${this.page + 1} of ${pages}</span><button type="button" data-step="1" ${this.page < pages - 1 ? '' : 'disabled'}>Next</button></div>` : ''}`;
    host.onclick = e => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-sort], [data-step]');
      if (!b) return;
      if (b.dataset.step) this.page += Number(b.dataset.step);
      else {
        const c = this.cols[Number(b.dataset.sort)]!;
        // First click: newest or largest first for dates and numbers, A to Z for text.
        if (c.label === this.sort) this.desc = !this.desc; else { this.sort = c.label; this.desc = !!(c.right || c.date); }
        this.page = 0;
      }
      this.render(host, count);
      if (b.dataset.sort) host.querySelector<HTMLButtonElement>(`[data-sort="${b.dataset.sort}"]`)?.focus();
    };
  }

  download() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff', csvOf(this.cols, this.matching())], { type: 'text/csv;charset=utf-8' }));
    a.download = `${this.file}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
}
