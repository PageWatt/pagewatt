// The comparison of advertising and PageWatt on /economics/: a plain model, every input visible on the page.
// Measured figures come from bench/RESULTS.md (reference laptop, Iris Xe GPU) and packages/spec/src/credits.ts.

/** Reference speeds at 100% of the reference GPU: what one reference hour produces. */
export const PER_REFERENCE_HOUR = {
  /** Moonshine-tiny: 23 seconds of audio per second → 23 hours of audio per reference hour. */
  transcribe: 23,
  /** all-MiniLM-L6-v2: 50,400 characters per second, about 5.2 characters per token → millions of tokens per reference hour. */
  embed: 50_400 * 3600 / 5.2 / 1e6
} as const;
export type OwnWork = 'none' | keyof typeof PER_REFERENCE_HOUR;

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

export interface Inputs {
  /** Traffic */
  visits: number; pages: number; minutes: number;
  /** Shares, 0 to 1 */
  desktop: number; webgpu: number; consent: number; adblock: number;
  /** Advertising: slots per page, publisher earnings per 1,000 views of one slot (USD) */
  slots: number; cpm: number;
  /** PageWatt: GPU cap (0 to 1), speed relative to the reference GPU, share of lending time with work, market price per reference hour */
  cap: number; speed: number; busy: number; price: number;
  /** The site's own AI work per month (audio hours or millions of tokens) and its price elsewhere per unit */
  own: OwnWork; ownAmount: number; ownPrice: number;
  /** Phones and tablets (SPEC §11): share with WebGPU (0 to 1), GPU cap (0 to 1), speed relative to the reference GPU, extra power (W) */
  mobileWebgpu: number; mobileCap: number; mobileSpeed: number; mobileWatts: number;
  /** Reader's side: extra power drawn while lending on a computer (W), electricity price per kWh */
  watts: number; kwh: number;
  /** Environment: emissions of display advertising per 1,000 impressions (gCO2e), of electricity per kWh (gCO2e) */
  adCo2: number; grid: number;
}

/** What a number of lending visits is worth: the site's own work first (at its price elsewhere), the rest sold or exchanged. */
export interface Capacity { lenders: number; referenceHours: number; ownHours: number; ownUnits: number; ownValue: number; soldHours: number; sold: number; credits: number; total: number }

/** Reference hours of one lending visit on a computer and on a phone or tablet. */
const perVisitHours = (i: Inputs) => ({
  computer: i.minutes / 60 * clamp01(i.cap) * i.speed * clamp01(i.busy),
  mobile: i.minutes / 60 * clamp01(i.mobileCap) * i.mobileSpeed * clamp01(i.busy)
});

/** Lending visits: visits with WebGPU whose reader accepts, from computers and from phones and tablets. */
export function lendersOf(i: Inputs) {
  const computer = i.visits * clamp01(i.desktop) * clamp01(i.webgpu) * clamp01(i.consent);
  const mobile = i.visits * (1 - clamp01(i.desktop)) * clamp01(i.mobileWebgpu) * clamp01(i.consent);
  return { computer, mobile, all: computer + mobile };
}

/** The capacity of a share (0 to 1) of all lending visits. */
export function capacity(i: Inputs, share = 1): Capacity {
  const l = lendersOf(i), h = perVisitHours(i);
  const lenders = l.all * share;
  const referenceHours = (l.computer * h.computer + l.mobile * h.mobile) * share;
  const perHour = i.own === 'none' ? 0 : PER_REFERENCE_HOUR[i.own];
  const ownHours = perHour > 0 ? Math.min(referenceHours, i.ownAmount / perHour) : 0;
  const ownUnits = ownHours * perHour, ownValue = ownUnits * i.ownPrice;
  const soldHours = referenceHours - ownHours, sold = soldHours * i.price;
  return { lenders, referenceHours, ownHours, ownUnits, ownValue, soldHours, sold, credits: soldHours * 3600, total: ownValue + sold };
}

export interface Result {
  views: number; lenders: number; lendShare: number; referenceHours: number;
  /** Monthly amounts in USD */
  adsOnly: number; adsWithoutLenders: number; ownValue: number; sold: number; pagewatt: number; hybrid: number;
  ownHours: number; soldHours: number; credits: number;
  /** Per 1,000 visits, USD */
  per1000: { ads: number; pagewatt: number; hybrid: number };
  /** Per single visit of each kind, USD */
  perAdVisit: number; perLendingVisit: number;
  /** Electricity paid by readers who lend, per month and per lending visit, USD */
  readerCost: number; readerCostPerVisit: number;
  /** All visitors offered PageWatt (a site without ads, or one replacing its ads) */
  all: Capacity;
  /** Only visitors who block ads are offered PageWatt: ad revenue is unchanged, everything they lend is added */
  blockers: Capacity;
  /** Visits that bring no advertising revenue today (ads blocked) */
  blockedVisits: number;
  /** Emissions in grams of CO2e: per visit with ads, per lending visit, and per month for each option */
  co2: { perAdVisit: number; perLendingVisit: number; adsMonth: number; pagewattMonth: number; perReferenceHour: number };
}


export function compare(i: Inputs): Result {
  const views = i.visits * i.pages;
  // Readers who lend: visits whose browser has WebGPU and whose reader accepts, on computers and on phones and tablets
  // (each with its own cap and speed; the speed of phones is an assumption until it is measured in the bench).
  const l = lendersOf(i), h = perVisitHours(i);
  const lenders = l.all;
  const lendShare = i.visits > 0 ? lenders / i.visits : 0;
  const referenceHours = l.computer * h.computer + l.mobile * h.mobile;
  // Electricity drawn by lenders' devices, in kWh.
  const kwhUsed = (l.computer * i.watts + l.mobile * i.mobileWatts) * i.minutes / 60 / 1000;
  // Advertising: views of pages whose ads are not blocked.
  const adsOnly = views * (1 - clamp01(i.adblock)) * i.slots * i.cpm / 1000;
  // Ads removed for readers who lend (taken evenly from all visitors, blockers included).
  const adsWithoutLenders = adsOnly * (1 - lendShare);
  // Capacity first covers the site's own work (valued at what it would cost elsewhere); the rest is sold.
  const perHour = i.own === 'none' ? 0 : PER_REFERENCE_HOUR[i.own];
  const ownHours = perHour > 0 ? Math.min(referenceHours, i.ownAmount / perHour) : 0;
  const ownValue = ownHours * perHour * i.ownPrice;
  const soldHours = referenceHours - ownHours;
  const sold = soldHours * i.price;
  const pagewatt = ownValue + sold;
  const hybrid = adsWithoutLenders + pagewatt;
  const k = i.visits > 0 ? 1000 / i.visits : 0;
  const readerCostPerVisit = lenders > 0 ? kwhUsed * i.kwh / lenders : i.minutes / 60 * i.watts / 1000 * i.kwh;
  return {
    views, lenders, lendShare, referenceHours, adsOnly, adsWithoutLenders, ownValue, sold, pagewatt, hybrid, ownHours, soldHours,
    credits: soldHours * 3600, // 1 credit = 1 second of reference work, if the surplus goes to the exchange instead
    per1000: { ads: adsOnly * k, pagewatt: pagewatt * k, hybrid: hybrid * k },
    perAdVisit: i.pages * (1 - clamp01(i.adblock)) * i.slots * i.cpm / 1000,
    perLendingVisit: (lenders > 0 ? referenceHours / lenders : h.computer) * i.price,
    readerCost: kwhUsed * i.kwh, readerCostPerVisit,
    all: capacity(i),
    blockers: capacity(i, clamp01(i.adblock)),
    blockedVisits: i.visits * clamp01(i.adblock),
    co2: {
      perAdVisit: i.pages * (1 - clamp01(i.adblock)) * i.slots * i.adCo2 / 1000,
      perLendingVisit: lenders > 0 ? kwhUsed * i.grid / lenders : i.minutes / 60 * i.watts / 1000 * i.grid,
      adsMonth: views * (1 - clamp01(i.adblock)) * i.slots * i.adCo2 / 1000,
      pagewattMonth: kwhUsed * i.grid,
      // Energy of one reference hour in a browser: the reference GPU at the cap draws `watts` and does `cap` of its full speed.
      perReferenceHour: i.cap > 0 && i.speed > 0 ? i.watts / (clamp01(i.cap) * i.speed) / 1000 * i.grid : 0
    }
  };
}

/** Defaults: sources are listed on the page next to each input. */
export const DEFAULTS: Inputs = {
  visits: 50_000, pages: 2, minutes: 3,
  desktop: 0.39, webgpu: 0.84, consent: 0.1, adblock: 0.3,
  slots: 2, cpm: 1.5,
  cap: 0.3, speed: 1, busy: 1, price: 0.15,
  own: 'none', ownAmount: 0, ownPrice: 0,
  mobileWebgpu: 0.7, mobileCap: 0.1, mobileSpeed: 0.5, mobileWatts: 1,
  watts: 5, kwh: 0.2,
  adCo2: 670, grid: 458
};
