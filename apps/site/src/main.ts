import { initThemeSwitch } from '@pagewatt/design/theme';
import { foldWhenFull } from '@pagewatt/design/fold';
import { isExternal } from './links.ts';
import { reducedMotion } from './util.ts';

// pagewatt.com: the small script every page loads. Everything here is progressive: pages read fine
// without it. No cookies, no analytics; the only thing stored is the theme choice (localStorage).

const $ = <T extends Element = HTMLElement>(s: string, root: ParentNode = document) => root.querySelector<T>(s);
const $$ = <T extends Element = HTMLElement>(s: string, root: ParentNode = document) => [...root.querySelectorAll<T>(s)];

// ---- Links added by scripts (market, AskBot, stats): external ones open in a new tab, like the pages' own ----
document.addEventListener('click', e => {
  const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
  if (a && !a.target && isExternal(a.href)) { a.target = '_blank'; a.rel = 'noopener'; }
});

// ---- Header: border once scrolled, mobile menu, dropdown ----
function header() {
  const h = $('[data-header]');
  if (h) {
    const onScroll = () => h.toggleAttribute('data-scrolled', scrollY > 8);
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }
  const toggle = $<HTMLButtonElement>('[data-menu-toggle]'), nav = $('#site-nav');
  if (toggle && nav) {
    const set = (open: boolean) => {
      toggle.setAttribute('aria-expanded', String(open));
      nav.toggleAttribute('data-open', open);
      document.body.style.overflow = open ? 'hidden' : '';
    };
    toggle.addEventListener('click', () => set(toggle.getAttribute('aria-expanded') !== 'true'));
    // A link to a place on the same page (such as the footer) closes the menu.
    nav.addEventListener('click', e => { if ((e.target as Element).closest('a[href^="#"]')) set(false); });
    window.addEventListener('keydown', e => { if (e.key === 'Escape' && nav.hasAttribute('data-open')) { set(false); toggle.focus(); } });
    const inner = $('.site-header__inner');
    const wide = matchMedia('(min-width: 961px)');
    if (h && inner) foldWhenFull(h, inner, compact => { if (!compact && wide.matches) set(false); });
    wide.addEventListener('change', e => { if (e.matches && !h?.hasAttribute('data-compact')) set(false); });
  }
  const dropdowns = $$<HTMLDetailsElement>('[data-dropdown]');
  document.addEventListener('click', e => dropdowns.forEach(d => { if (d.open && !d.contains(e.target as Node)) d.open = false; }));
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    dropdowns.forEach(d => { if (d.open) { d.open = false; $('summary', d)?.focus(); } });
  });
}

// ---- Reveal and draw on scroll ----
function reveal() {
  const els = $$('.reveal, .draw');
  if (!('IntersectionObserver' in window) || reducedMotion()) { els.forEach(e => e.classList.add('is-in')); return; }
  const io = new IntersectionObserver(entries => entries.forEach(e => {
    if (!e.isIntersecting) return;
    e.target.classList.add('is-in');
    io.unobserve(e.target);
  }), { rootMargin: '0px 0px -12% 0px', threshold: 0.12 });
  els.forEach(e => io.observe(e));
}

// ---- Scrollytelling: the step nearest the middle of the screen drives the sticky figure ----
function scrolly() {
  for (const box of $$('[data-scrolly]')) {
    // One figure per layout (wide and narrow); CSS shows the one that fits, both follow the step.
    const figs = $$<SVGElement>('[data-scrolly-figure]', box), steps = $$('[data-step]:not([data-scrolly-figure])', box);
    if (!figs.length || !steps.length) continue;
    const set = (step: HTMLElement) => {
      steps.forEach(s => s.toggleAttribute('data-current', s === step));
      figs.forEach(f => { f.dataset.step = step.dataset.step ?? '1'; });
    };
    set(steps[0]!);
    const io = new IntersectionObserver(entries => entries.forEach(e => { if (e.isIntersecting) set(e.target as HTMLElement); }),
      { rootMargin: '-45% 0px -45% 0px' });
    steps.forEach(s => io.observe(s));
  }
}

// ---- Tables: on narrow screens, rows of three or more columns read as cards labeled by the header ----
function tables() {
  for (const t of $$<HTMLTableElement>('.table-wrap > table:not(.compare)')) {
    const first = t.rows[0];
    const head = t.tHead?.rows[0] ?? (first && [...first.cells].every(c => c.tagName === 'TH') ? first : undefined);
    if (!head || head.cells.length < 3) continue;
    const labels = [...head.cells].map(c => (c.textContent ?? '').trim());
    head.toggleAttribute('data-head', true);
    for (const row of t.rows) {
      if (row === head || row.parentElement === t.tHead) continue;
      [...row.cells].forEach((c, i) => { if (labels[i]) c.dataset.label = labels[i]; });
    }
    t.toggleAttribute('data-cards', true);
  }
}

// ---- Code blocks: a copy button ----
function code() {
  for (const block of $$('.code')) {
    const head = $('.code__head', block), pre = $('pre', block);
    if (!head || !pre || $('.copy', head)) continue;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'copy'; b.textContent = 'Copy';
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(pre.innerText.replace(/\n$/, '')); b.textContent = 'Copied'; }
      catch { b.textContent = 'Select and copy'; }
      setTimeout(() => { b.textContent = 'Copy'; }, 1600);
    });
    head.append(b);
  }
}

// ---- Docs: heading anchors, "On this page", current section ----
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
function docs() {
  const main = $('[data-doc]');
  if (!main) return;
  const heads = $$<HTMLHeadingElement>('h2, h3', main).filter(h => !h.closest('.faq, .pager, header'));
  for (const h of heads) {
    if (!h.id) h.id = slug(h.textContent ?? '');
    const a = document.createElement('a');
    a.className = 'anchor'; a.href = `#${h.id}`; a.textContent = '#';
    a.setAttribute('aria-label', `Link to ${h.textContent}`);
    h.append(a);
  }
  const toc = $('[data-toc]');
  const h2s = heads.filter(h => h.tagName === 'H2');
  if (toc && h2s.length > 1) {
    toc.innerHTML = `<h2>On this page</h2><ul>${h2s.map(h => `<li><a href="#${h.id}">${(h.firstChild?.textContent ?? '').replace(/</g, '&lt;')}</a></li>`).join('')}</ul>`;
    const links = new Map(h2s.map(h => [h.id, $(`a[href="#${h.id}"]`, toc)!]));
    const io = new IntersectionObserver(entries => entries.forEach(e => {
      if (!e.isIntersecting) return;
      links.forEach((a, id) => a.toggleAttribute('data-current', id === e.target.id));
    }), { rootMargin: '0px 0px -70% 0px' });
    h2s.forEach(h => io.observe(h));
  }
  // The docs menu starts closed on small screens (open without JavaScript, so it stays reachable).
  const menu = $<HTMLDetailsElement>('[data-docs-nav]');
  if (menu && matchMedia('(max-width: 860px)').matches) menu.open = false;
}

initThemeSwitch();
header();
reveal();
scrolly();
tables();
code();
docs();

// Page-specific pieces load only where they are used.
const map = $('canvas[data-netmap]');
if (map) void import('./netmap.ts').then(m => m.netmap(map as HTMLCanvasElement));
if ($('[data-mock], [data-net], [data-live]')) void import('./live.ts').then(m => m.start());
if ($('[data-impact]')) void import('./impact.ts').then(m => m.start());
if ($('[data-project], [data-project-line]')) void import('./project.ts').then(m => m.start());
if ($('[data-market]')) void import('./market.ts').then(m => m.start());
if ($('[data-savings]')) void import('./savings.ts').then(m => m.start());
if ($('[data-econ]')) void import('./economics.ts').then(m => m.start());

// AskBot (/ask/): its code and styles load only on that page.
const askPage = $('[data-ask-page]');
if (askPage) void import('./ask/ask.ts').then(m => m.mountPage(askPage));
