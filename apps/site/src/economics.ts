// /economics/: the calculator, the scenarios and the scorecards. Every figure is recomputed from the inputs on the page
// (economics-model.ts); the market price is read live from api.pagewatt.com until the reader changes it.
import { compare, DEFAULTS, type Inputs, type OwnWork } from './economics-model.ts';

const API = 'https://api.pagewatt.com';
const TIERS = [10_000, 100_000, 1_000_000];
/** Prices elsewhere for the site's own work (sources on the page). */
const OWN = {
  none: { unit: '', price: 0, amount: 0 },
  transcribe: { unit: 'hours of audio', price: 0.36, amount: 50 },
  embed: { unit: 'million tokens', price: 0.02, amount: 20 }
} as const;

const usd = (n: number) => {
  if (!Number.isFinite(n)) return '–';
  const a = Math.abs(n);
  const d = a === 0 ? 0 : a < 0.01 ? Math.min(6, Math.ceil(-Math.log10(a)) + 1) : a < 100 ? 2 : 0;
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
};
const num = (n: number, d = 0) => n.toLocaleString('en-US', { maximumFractionDigits: d });

export function start() {
  const form = document.querySelector<HTMLFormElement>('[data-econ]');
  if (!form) return;
  const field = (n: string) => form.elements.namedItem(n) as HTMLInputElement | HTMLSelectElement | null;
  const val = (n: string) => Math.max(0, Number(field(n)?.value) || 0);
  const set = (k: string, v: string) => document.querySelectorAll(`[data-o="${k}"]`).forEach(el => { el.textContent = v; });
  let priceTouched = false;

  const read = (): Inputs => {
    const own = (field('own')?.value ?? 'none') as OwnWork;
    return {
      visits: val('visits'), pages: val('pages'), minutes: val('minutes'),
      desktop: val('desktop') / 100, webgpu: val('webgpu') / 100, consent: val('consent') / 100, adblock: val('adblock') / 100,
      slots: val('slots'), cpm: val('cpm'),
      cap: val('cap') / 100, speed: val('speed'), busy: val('busy') / 100, price: val('price'),
      own, ownAmount: own === 'none' ? 0 : val('ownAmount'), ownPrice: own === 'none' ? 0 : val('ownPrice'),
      watts: val('watts'), kwh: val('kwh')
    };
  };

  const bars = (rows: Array<{ name: string; ads: number; sold: number; own: number }>) => {
    const max = Math.max(...rows.map(r => r.ads + r.sold + r.own), 1e-9);
    const seg = (cls: string, v: number, label: string) => v > 0 ? `<i class="econ-bar__seg ${cls}" style="width:${(v / max * 100).toFixed(2)}%" title="${label}: ${usd(v)}"></i>` : '';
    return rows.map(r => `<div class="econ-bar"><span class="econ-bar__name">${r.name}</span><span class="econ-bar__track">${seg('k-ads', r.ads, 'Advertising')}${seg('k-sold', r.sold, 'Capacity sold')}${seg('k-ownwork', r.own, 'Own work, at its price elsewhere')}</span><span class="econ-bar__value">${usd(r.ads + r.sold + r.own)}</span></div>`).join('');
  };

  const update = () => {
    const i = read(), r = compare(i);
    document.querySelectorAll<HTMLButtonElement>('[data-slots]').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.slots) === i.slots)));
    const own = OWN[i.own];
    form.querySelectorAll<HTMLElement>('[data-own-only]').forEach(el => { el.hidden = i.own === 'none'; });
    form.querySelectorAll<HTMLElement>('[data-own-none]').forEach(el => { el.hidden = i.own !== 'none'; });
    set('ownUnit', own.unit);

    set('ads', usd(r.adsOnly)); set('pagewatt', usd(r.pagewatt)); set('hybrid', usd(r.hybrid));
    set('adsNote', `${num(i.slots)} ad slot${i.slots === 1 ? '' : 's'} per page, ${num(r.views)} page views, ${num(i.adblock * 100)}% blocked.`);
    set('pagewattNote', `${num(r.lenders)} lending visits (${num(r.lendShare * 100, 1)}% of visits), ${num(r.referenceHours, 1)} reference hours.`);
    set('hybridNote', `Ads for the ${num(100 - r.lendShare * 100, 1)}% of visits that do not lend, PageWatt for the others.`);
    set('lenders', num(r.lenders)); set('refHours', num(r.referenceHours, 1)); set('credits', num(r.credits));
    set('ownValue', usd(r.ownValue)); set('sold', usd(r.sold)); set('ownHours', num(r.ownHours, 1)); set('soldHours', num(r.soldHours, 1));
    set('perAdVisit', usd(r.perAdVisit)); set('perLendingVisit', usd(r.perLendingVisit)); set('readerCostPerVisit', usd(r.readerCostPerVisit));
    set('readerCost', usd(r.readerCost));
    set('ratio', r.perAdVisit > 0 ? `${num(r.perLendingVisit / r.perAdVisit * 100)}%` : '–');

    const chart = document.querySelector('[data-o="bars"]');
    if (chart) chart.innerHTML = bars([
      { name: 'Advertising only', ads: r.adsOnly, sold: 0, own: 0 },
      { name: 'PageWatt only', ads: 0, sold: r.sold, own: r.ownValue },
      { name: 'Ads for readers who do not lend', ads: r.adsWithoutLenders, sold: r.sold, own: r.ownValue }
    ]);

    const tiers = document.querySelector('[data-o="tiers"]');
    if (tiers) tiers.innerHTML = [...TIERS, -1].map(v => {
      const t = v < 0 ? r : compare({ ...i, visits: v });
      const name = v < 0 ? 'Per 1,000 visits' : `${num(v)} visits`;
      const [a, p, h] = v < 0 ? [r.per1000.ads, r.per1000.pagewatt, r.per1000.hybrid] : [t.adsOnly, t.pagewatt, t.hybrid];
      return `<tr${v < 0 ? ' class="econ-total"' : ''}><th scope="row">${name}</th><td class="num">${usd(a)}</td><td class="num">${usd(p)}</td><td class="num">${usd(h)}</td><td class="num">${v < 0 ? '' : num(t.referenceHours, 1)}</td></tr>`;
    }).join('');
  };

  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-slots]'))
    b.addEventListener('click', () => { const s = field('slots'); if (s) { s.value = b.dataset.slots!; update(); } });
  field('own')?.addEventListener('change', () => {
    const o = OWN[(field('own')!.value as OwnWork)];
    const a = field('ownAmount'), p = field('ownPrice');
    if (a) a.value = String(o.amount);
    if (p) p.value = String(o.price);
  });
  field('price')?.addEventListener('input', () => { priceTouched = true; });
  form.addEventListener('input', update);
  form.addEventListener('change', update);
  form.addEventListener('submit', e => e.preventDefault());
  form.querySelector('[data-reset]')?.addEventListener('click', () => {
    for (const [k, v] of Object.entries(DEFAULTS)) {
      const f = field(k);
      if (!f || k === 'price') continue;
      f.value = ['desktop', 'webgpu', 'consent', 'adblock', 'cap', 'busy'].includes(k) ? String(Math.round((v as number) * 100)) : String(v);
    }
    update();
  });
  update();

  // The live market price per reference hour (last trade), unless the reader has typed one.
  void fetch(`${API}/v1/market`, { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then((m: { usdPerReferenceHour?: number | null } | null) => {
    const p = m?.usdPerReferenceHour;
    if (typeof p !== 'number' || priceTouched) return;
    const f = field('price');
    if (f) f.value = p.toFixed(3);
    set('livePrice', `${usd(p)} per reference hour, the last price on the market`);
    update();
  }).catch(() => {});
}
