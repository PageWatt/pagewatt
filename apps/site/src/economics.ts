// /economics/: what PageWatt brings a website, in the cases where it fits (a site without ads; the visitors who block a
// site's ads; a site's own AI work), and the full comparison with advertising. Visits from computers and from phones
// and tablets are counted, each with its own cap and speed (the speed of phones is an assumption until it is measured). Every figure is
// recomputed from the inputs on the page (economics-model.ts); the market price is read live from api.pagewatt.com until
// the reader changes it.
import { compare, DEFAULTS, lendersOf, type Inputs, type OwnWork } from './economics-model.ts';

const API = 'https://api.pagewatt.com';
const TIERS = [10_000, 100_000, 1_000_000];
type Case = 'free' | 'ads';
/** Prices elsewhere for the site's own work (sources on the page). */
const OWN = {
  none: { unit: '', short: '', price: 0, amount: 0 },
  transcribe: { unit: 'hours of audio', short: 'h of audio', price: 0.36, amount: 50 },
  embed: { unit: 'million tokens', short: 'M tokens', price: 0.02, amount: 20 }
} as const;

const usd = (n: number) => {
  if (!Number.isFinite(n)) return '–';
  const a = Math.abs(n);
  const d = a === 0 ? 0 : a < 0.01 ? Math.min(6, Math.ceil(-Math.log10(a)) + 1) : a < 100 ? 2 : 0;
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
};
const num = (n: number, d = 0) => n.toLocaleString('en-US', { maximumFractionDigits: d });
const PERCENT = ['webgpu', 'consent', 'adblock', 'cap', 'busy', 'desktop', 'mobileWebgpu', 'mobileCap'];

export function start() {
  const form = document.querySelector<HTMLFormElement>('[data-econ]');
  if (!form) return;
  const field = (n: string) => form.elements.namedItem(n) as HTMLInputElement | HTMLSelectElement | null;
  const val = (n: string) => Math.max(0, Number(field(n)?.value) || 0);
  const set = (k: string, v: string) => document.querySelectorAll(`[data-o="${k}"]`).forEach(el => { el.textContent = v; });
  const html = (k: string, v: string) => { const el = document.querySelector(`[data-o="${k}"]`); if (el) el.innerHTML = v; };
  let priceTouched = false, view: Case = location.hash === '#ads' ? 'ads' : 'free'; // #ads: a link straight to the site-with-ads case

  const read = (): Inputs => {
    const own = (field('own')?.value ?? 'none') as OwnWork;
    return {
      visits: val('visits'), pages: val('pages'), minutes: val('minutes'),
      desktop: val('desktop') / 100,
      mobileWebgpu: val('mobileWebgpu') / 100, mobileCap: val('mobileCap') / 100, mobileSpeed: val('mobileSpeed'), mobileWatts: val('mobileWatts'),
      webgpu: val('webgpu') / 100, consent: val('consent') / 100, adblock: val('adblock') / 100,
      slots: val('slots'), cpm: val('cpm'),
      cap: val('cap') / 100, speed: val('speed'), busy: val('busy') / 100, price: val('price'),
      own, ownAmount: own === 'none' ? 0 : val('ownAmount'), ownPrice: own === 'none' ? 0 : val('ownPrice'),
      watts: val('watts'), kwh: val('kwh'), adCo2: val('adCo2'), grid: val('grid')
    };
  };

  /** Horizontal bars: advertising (gray), capacity sold (blue), own work (violet), one row per option. */
  const bars = (rows: Array<{ name: string; ads: number; sold: number; own: number; note?: string }>) => {
    const max = Math.max(...rows.map(r => r.ads + r.sold + r.own), 1e-9);
    const seg = (cls: string, v: number, label: string) => v > 0 ? `<i class="econ-bar__seg ${cls}" style="width:${(v / max * 100).toFixed(2)}%" title="${label}: ${usd(v)}"></i>` : '';
    return rows.map(r => `<div class="econ-bar"><span class="econ-bar__name">${r.name}</span><span class="econ-bar__track">${seg('k-ads', r.ads, 'Advertising')}${seg('k-sold', r.sold, 'Capacity sold')}${seg('k-ownwork', r.own, 'Own work, at its price elsewhere')}</span><span class="econ-bar__value">${usd(r.ads + r.sold + r.own)}${r.note ? ` <small>${r.note}</small>` : ''}</span></div>`).join('');
  };

  const update = () => {
    const i = read(), r = compare(i), own = OWN[i.own];
    document.querySelectorAll<HTMLButtonElement>('[data-slots]').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.slots) === i.slots)));
    document.querySelectorAll<HTMLButtonElement>('[data-case]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.case === view)));
    document.querySelectorAll<HTMLElement>('[data-show]').forEach(el => { el.hidden = el.dataset.show !== view; });
    form.querySelectorAll<HTMLElement>('[data-own-only]').forEach(el => { el.hidden = i.own === 'none'; });
    set('ownUnit', own.unit);
    set('basis', `Figures per month for ${num(i.visits)} visits (${num(i.desktop * 100)}% from computers), ${num(i.pages, 1)} pages and ${num(i.minutes, 1)} minutes per visit, ${num(i.consent * 100)}% of readers agreeing to lend, and the other assumptions below.`);

    // A site without ads: every visitor can be offered PageWatt.
    const a = r.all;
    set('freeTotal', usd(a.total));
    set('freeOwn', i.own === 'none' ? '–' : `${num(a.ownUnits, a.ownUnits < 10 ? 1 : 0)} ${own.short}`);
    set('freeOwnNote', i.own === 'none' ? 'Choose the site\'s own AI work above.' : `Worth ${usd(a.ownValue)} at the price of a hosted service${a.ownUnits < i.ownAmount - 1e-9 ? `, out of the ${num(i.ownAmount)} needed` : ''}.`);
    set('freeSold', usd(a.sold));
    set('freeSoldNote', `${num(a.soldHours, 1)} reference hours, or ${num(a.credits)} credits through the exchange.`);
    set('freeLenders', num(a.lenders));
    // Phones and tablets: their speed is an estimate (0.25× to 1× the reference GPU) until measured in the bench.
    const lo = compare({ ...i, mobileSpeed: 0.25 }).all.total, hi = compare({ ...i, mobileSpeed: 1 }).all.total;
    set('mobileRange', lendersOf(i).mobile > 0 ? `Over that range, PageWatt's monthly total for a site without ads would be between ${usd(lo)} and ${usd(hi)} with the other values above, against ${usd(a.total)} at the speed entered.` : '');
    set('freeLendersNote', `${num(r.lendShare * 100, 1)}% of visits: with WebGPU, and whose reader agrees. ${num(lendersOf(i).mobile)} of them on phones and tablets.`);

    // A site with ads: only the visitors who block them are offered PageWatt.
    const b = r.blockers;
    set('addTotal', '+' + usd(b.total));
    set('blocked', num(r.blockedVisits));
    set('ads', usd(r.adsOnly));
    set('adsNote', `${num(i.slots)} ad slot${i.slots === 1 ? '' : 's'} per page, ${num(r.views)} page views, ${num(i.adblock * 100)}% blocked.`);
    set('ratio', r.perAdVisit > 0 ? `${num(r.perLendingVisit / r.perAdVisit * 100)}%` : '–');

    html('bars', view === 'free'
      ? bars([{ name: 'Without PageWatt', ads: 0, sold: 0, own: 0 }, { name: 'With PageWatt', ads: 0, sold: a.sold, own: a.ownValue }])
      : bars([{ name: 'Ads today', ads: r.adsOnly, sold: 0, own: 0 }, { name: 'Ads, and PageWatt for visitors who block them', ads: r.adsOnly, sold: b.sold, own: b.ownValue, note: r.adsOnly > 0 ? `+${num(b.total / r.adsOnly * 100, 1)}%` : '' }]));

    set('perAdVisit', usd(r.perAdVisit)); set('perLendingVisit', usd(r.perLendingVisit));
    set('readerCostPerVisit', usd(r.readerCostPerVisit)); set('readerCost', usd(r.readerCost));

    // Environmental cost: grams of CO2e.
    const g = (n: number) => n >= 1e6 ? `${num(n / 1e6, 2)} t` : n >= 1000 ? `${num(n / 1000, n < 1e4 ? 1 : 0)} kg` : `${num(n, n < 1 ? 3 : n < 10 ? 2 : 0)} g`;
    set('co2AdVisit', g(r.co2.perAdVisit)); set('co2LendVisit', g(r.co2.perLendingVisit));
    set('co2AdsMonth', g(r.co2.adsMonth)); set('co2PwMonth', g(r.co2.pagewattMonth)); set('co2RefHour', g(r.co2.perReferenceHour));
    const top = Math.max(r.co2.adsMonth, r.co2.pagewattMonth, 1e-9);
    html('co2bars', [['Advertising', 'k-ads', r.co2.adsMonth], ['PageWatt', 'k-sold', r.co2.pagewattMonth]].map(([name, cls, v]) =>
      `<div class="econ-bar"><span class="econ-bar__name">${name}</span><span class="econ-bar__track">${(v as number) > 0 ? `<i class="econ-bar__seg ${cls}" style="width:${((v as number) / top * 100).toFixed(2)}%"></i>` : ''}</span><span class="econ-bar__value">${g(v as number)}</span></div>`).join(''));

    const rows = [...TIERS, -1].map(v => ({ v, t: v < 0 ? r : compare({ ...i, visits: v }) }));
    const per = (n: number) => i.visits > 0 ? n * 1000 / i.visits : 0;
    const name = (v: number) => v < 0 ? 'Per 1,000 visits' : `${num(v)} visits`;
    const tr = (v: number, cells: string[]) => `<tr${v < 0 ? ' class="econ-total"' : ''}><th scope="row">${name(v)}</th>${cells.map(c => `<td class="num">${c}</td>`).join('')}</tr>`;
    if (view === 'free') {
      html('tierHead', '<tr><th>Visits per month</th><th class="num">Lending visits</th><th class="num">Reference hours</th><th class="num">Own work</th><th class="num">Sold</th><th class="num">Total</th></tr>');
      html('tiers', rows.map(({ v, t }) => {
        const c = v < 0 ? { lenders: per(t.all.lenders), referenceHours: per(t.all.referenceHours), ownValue: per(t.all.ownValue), sold: per(t.all.sold), total: per(t.all.total) } : t.all;
        return tr(v, [num(c.lenders), num(c.referenceHours, 1), usd(c.ownValue), usd(c.sold), usd(c.total)]);
      }).join(''));
    } else {
      html('tierHead', '<tr><th>Visits per month</th><th class="num">Ads today</th><th class="num">Added by PageWatt</th><th class="num">Total</th><th class="num">Change</th></tr>');
      html('tiers', rows.map(({ v, t }) => {
        const ads = v < 0 ? per(t.adsOnly) : t.adsOnly, add = v < 0 ? per(t.blockers.total) : t.blockers.total;
        return tr(v, [usd(ads), '+' + usd(add), usd(ads + add), ads > 0 ? `+${num(add / ads * 100, 1)}%` : '–']);
      }).join(''));
    }
    html('replace', rows.map(({ v, t }) => {
      const [x, y, z] = v < 0 ? [per(t.adsOnly), per(t.pagewatt), per(t.hybrid)] : [t.adsOnly, t.pagewatt, t.hybrid];
      return tr(v, [usd(x), usd(y), usd(z)]);
    }).join(''));
  };

  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-case]'))
    btn.addEventListener('click', () => { view = btn.dataset.case as Case; history.replaceState(null, '', view === 'ads' ? '#ads' : location.pathname); update(); });
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-slots]'))
    btn.addEventListener('click', () => { const s = field('slots'); if (s) { s.value = btn.dataset.slots!; update(); } });
  field('own')?.addEventListener('change', () => {
    const o = OWN[(field('own')!.value as OwnWork)];
    const amount = field('ownAmount'), price = field('ownPrice');
    if (amount) amount.value = String(o.amount);
    if (price) price.value = String(o.price);
  });
  field('price')?.addEventListener('input', () => { priceTouched = true; });
  form.addEventListener('input', update);
  form.addEventListener('change', update);
  form.addEventListener('submit', e => e.preventDefault());
  form.querySelector('[data-reset]')?.addEventListener('click', () => {
    for (const [k, v] of Object.entries(DEFAULTS)) {
      const f = field(k);
      if (!f || k === 'price' || k === 'own') continue;
      f.value = PERCENT.includes(k) ? String(Math.round((v as number) * 100)) : String(v);
    }
    update();
  });
  update();

  // The live market price per reference hour (last trade), unless the reader has typed one.
  void fetch(`${API}/v1/market`, { cache: 'no-store' }).then(res => res.ok ? res.json() : null).then((m: { usdPerReferenceHour?: number | null } | null) => {
    const p = m?.usdPerReferenceHour;
    if (typeof p !== 'number' || priceTouched) return;
    const f = field('price');
    if (f) f.value = p.toFixed(3);
    set('livePrice', `${usd(p)} per reference hour, the last price on the market`);
    update();
  }).catch(() => {});
}
