import { describe, expect, it } from 'vitest';
import { csvOf, DataTable, sortRows, type Column } from '../src/data-table.ts';

const cols: Column[] = [
  { label: 'Name', value: r => r.name, html: r => r.name },
  { label: 'Joined', value: r => r.at, html: () => '', date: true },
  { label: 'Tasks', value: r => r.n, html: r => r.n, right: true }];
const rows = [{ name: 'b', at: 0, n: 2 }, { name: 'A, Inc', at: null, n: 10 }, { name: '=HYPERLINK("x")', at: 1000, n: 1 }];

describe('data table', () => {
  it('sorts numbers and text, with empty values last both ways', () => {
    expect(sortRows(rows, r => r.n, true).map(r => r.n)).toEqual([10, 2, 1]);
    expect(sortRows(rows, r => r.at, false).map(r => r.at)).toEqual([0, 1000, null]);
    expect(sortRows(rows, r => r.at, true).map(r => r.at)).toEqual([1000, 0, null]);
  });
  it('exports quoted values, ISO dates, and no spreadsheet formulas', () => {
    expect(csvOf(cols, rows).split('\r\n')).toEqual(['Name,Joined,Tasks', 'b,1970-01-01T00:00:00.000Z,2', '"A, Inc",,10', `"'=HYPERLINK(""x"")",1970-01-01T00:00:01.000Z,1`, '']);
  });
  it('searches the visible text', () => {
    const t = new DataTable(cols, 'Tasks', 'f'); t.rows = rows; t.query = 'inc';
    expect(t.matching().map(r => r.n)).toEqual([10]);
  });
});
