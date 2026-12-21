// Numbers about the software (npm, PyPI, GitHub, Edge Add-ons), from GET /v1/project: one line on the home page,
// a table on /stats/. Without an answer, the line stays hidden and the table keeps its dashes.

interface Project {
  at: number;
  npm?: { version: string; downloads30Days: number }; pypi?: { version: string; downloads30Days: number };
  github?: { stars: number; forks: number; workerDownloads: number }; edge?: { users: number };
}
const fmt = (n: number) => n.toLocaleString('en-US');
const many = (n: number, one: string, more: string) => `${fmt(n)} ${n === 1 ? one : more}`;

export async function start() {
  const line = document.querySelector<HTMLElement>('[data-project-line]'), table = document.querySelector<HTMLElement>('[data-project]');
  if (!line && !table) return;
  let p: Project;
  try {
    const r = await fetch('https://api.pagewatt.com/v1/project', { headers: { accept: 'application/json' }, cache: 'no-cache' });
    if (!r.ok) return;
    p = await r.json() as Project;
  } catch { return; }
  const show = (root: HTMLElement, name: string, value: string | undefined) => {
    const e = root.querySelector<HTMLElement>(`[data-p="${name}"]`);
    if (e && value !== undefined) { e.textContent = value; e.closest<HTMLElement>('[data-p-item]')?.removeAttribute('hidden'); }
  };
  if (line) {
    // A count of zero says nothing useful here; /stats/ lists every number.
    show(line, 'npm', p.npm?.downloads30Days ? many(p.npm.downloads30Days, 'download', 'downloads') : undefined);
    show(line, 'pypi', p.pypi?.downloads30Days ? many(p.pypi.downloads30Days, 'download', 'downloads') : undefined);
    show(line, 'stars', p.github?.stars ? many(p.github.stars, 'star', 'stars') : undefined);
    line.hidden = !line.querySelector('[data-p-item]:not([hidden])');
  }
  if (table) {
    show(table, 'npm', p.npm && fmt(p.npm.downloads30Days)); show(table, 'npm.version', p.npm?.version);
    show(table, 'pypi', p.pypi && fmt(p.pypi.downloads30Days)); show(table, 'pypi.version', p.pypi?.version);
    show(table, 'worker', p.github && fmt(p.github.workerDownloads)); show(table, 'edge', p.edge && fmt(p.edge.users));
    show(table, 'stars', p.github && fmt(p.github.stars)); show(table, 'forks', p.github && fmt(p.github.forks));
  }
}
