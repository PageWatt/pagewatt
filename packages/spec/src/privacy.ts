// Privacy levels (SPEC.md §6.5). Every job picks one; the customer (site owner or buyer) decides which
// work runs at which level. The level decides who may receive the job's tasks and what its inputs may be.
//
//   open           public content only, any consenting visitor (the default; what PageWatt always did)
//   private-fleet  any content, only the organization's own members' enrolled devices
//   fragmented     pseudonymized small fragments, shuffled, any consenting visitor (partial privacy)
//   encrypted      reserved: homomorphic jobs, built separately (LEVEL_RULES.encrypted, canLease hook)

import { validateFheJob } from '@pagewatt/fhe/job';
import { personalData } from './order.ts';

export type PrivacyLevel = 'open' | 'private-fleet' | 'fragmented' | 'encrypted';
export const PRIVACY_LEVELS: PrivacyLevel[] = ['open', 'private-fleet', 'fragmented', 'encrypted'];

/** The `visibility` each level declares (kept for backward compatibility: v0.2 jobs say "public-content-only"). */
export const VISIBILITY: Record<PrivacyLevel, string> = {
  open: 'public-content-only',
  'private-fleet': 'org-private',
  fragmented: 'pseudonymized',
  encrypted: 'encrypted'
};

/** Plain, honest explanations for the dashboard and docs. */
export const PRIVACY_INFO: Record<PrivacyLevel, { label: string; who: string; what: string; limits: string }> = {
  open: {
    label: 'Open',
    who: 'Any visitor who agreed to lend their browser, on any site.',
    what: 'Public content only: pages, audio and images anyone can already read.',
    limits: 'Contributors can read every input, so this level is suitable only for content that is already public.'
  },
  'private-fleet': {
    label: 'Private fleet',
    who: "Only your organization's members, on devices that they have enrolled. Visitors and other organizations are excluded.",
    what: 'Any content your members may see: uploaded files, or intranet URLs their own browser can open.',
    limits: 'Members can read what their device works on. Throughput is limited to your own devices. The jobs are not sold on the market.'
  },
  fragmented: {
    label: 'Fragmented',
    who: 'Any consenting visitor, like open work.',
    what: 'Text you pseudonymized on your side: names, emails, numbers and similar data are replaced by placeholders, and the text is divided into small fragments and shuffled.',
    limits: 'This level gives partial privacy and is not encryption. The words around the placeholders remain readable, and some names are not detected. It is intended for text of low sensitivity. Tasks that need the whole document lose quality.'
  },
  encrypted: {
    label: 'Encrypted',
    who: 'Any consenting visitor.',
    what: 'Numeric features you encrypted on your side (CKKS homomorphic encryption): contributors compute scores without reading inputs or results.',
    limits: 'Only small linear models (classification, scoring on embeddings you computed). Contributors see the model weights, item counts and timing. Prototype.'
  }
};

/** The `fragment` block of a fragmented job: the format its inputs follow. */
export interface FragmentFormat {
  /** Placeholder format the pseudonymizer used. */
  format: 'pagewatt/pseudo@1';
  /** Longest fragment in characters. */
  max_chars: number;
}
export const FRAGMENT_MIN_CHARS = 40;
export const FRAGMENT_MAX_CHARS = 2000;
/** Placeholders written by @pagewatt/fragment, e.g. [NAME_3], [EMAIL_1]. */
export const PLACEHOLDER = /\[(NAME|PERSON|ORG|EMAIL|PHONE|IBAN|CARD|URL|NUM|ENTITY)_(\d{1,5})\]/g;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** An http(s) URL without credentials in it. Private-fleet inputs may point at intranet hosts: the member's own browser fetches them. */
export function isFetchableUrl(s: unknown): boolean {
  if (typeof s !== 'string') return false;
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
  } catch { return false; }
}

/** An encrypted (homomorphic) job: runtime "fhe", privacy "encrypted" (SPEC §6.6). */
export const isFheJob = (job: { privacy?: unknown; runtime?: unknown }): boolean => job.privacy === 'encrypted' || job.runtime === 'fhe';

export const levelOf = (job: { privacy?: unknown }): PrivacyLevel =>
  PRIVACY_LEVELS.includes(job.privacy as PrivacyLevel) ? job.privacy as PrivacyLevel : 'open';

type Rule = (j: Record<string, unknown>, errors: string[]) => void;

/**
 * Per-level rules, run by validateJob after the common checks. `source` URL checks for open jobs stay in
 * validateJob (public http(s) only). The encrypted entry is the hook for the homomorphic level.
 */
export const LEVEL_RULES: Record<PrivacyLevel, Rule> = {
  open: () => {},
  'private-fleet': (j, errors) => {
    const f = j.fleet;
    if (!isObj(f) || (f.data !== 'e2e' && f.data !== 'hybrid')) errors.push('fleet.data: "e2e" (encrypted inputs through PageWatt) or "hybrid" (devices fetch inputs and post results inside your network)');
    else {
      if (f.data === 'hybrid' && !isFetchableUrl(f.results_url)) errors.push('fleet.results_url: your own endpoint (http(s) URL) where devices post results');
      if (f.data === 'e2e' && f.results_url !== undefined) errors.push('fleet.results_url: only for hybrid jobs');
      if (f.duplicate_check !== undefined && (f.data !== 'e2e' || typeof f.duplicate_check !== 'number' || !(f.duplicate_check >= 0 && f.duplicate_check <= 0.5)))
        errors.push('fleet.duplicate_check: e2e jobs only, a share of tasks from 0 to 0.5 run twice and compared in your dashboard');
      for (const k of Object.keys(f)) if (k !== 'data' && k !== 'results_url' && k !== 'duplicate_check') errors.push(`fleet: unknown field "${k}"`);
    }
    const s = j.source as Record<string, unknown> | undefined;
    if (s?.type === 'sitemap') errors.push('source: private-fleet jobs use uploaded files or URLs (the platform never crawls private sites)');
    if (Array.isArray(j.modes) && j.modes.some(m => m !== 'own')) errors.push('modes: private-fleet work runs only on your own fleet ("own"): never exchange or the market');
  },
  fragmented: (j, errors) => {
    const f = j.fragment;
    if (!isObj(f)) errors.push('fragment: required for fragmented jobs ({ format: "pagewatt/pseudo@1", max_chars })');
    else {
      if (f.format !== 'pagewatt/pseudo@1') errors.push('fragment.format: "pagewatt/pseudo@1"');
      if (!Number.isInteger(f.max_chars) || (f.max_chars as number) < FRAGMENT_MIN_CHARS || (f.max_chars as number) > FRAGMENT_MAX_CHARS)
        errors.push(`fragment.max_chars: integer from ${FRAGMENT_MIN_CHARS} to ${FRAGMENT_MAX_CHARS}`);
      for (const k of Object.keys(f)) if (k !== 'format' && k !== 'max_chars') errors.push(`fragment: unknown field "${k}"`);
    }
    const s = j.source as Record<string, unknown> | undefined;
    if (s && s.type !== 'upload') errors.push('source.type: fragmented jobs send their fragments as inputs ("upload")');
  },
  // Encrypted jobs are validated by @pagewatt/fhe (validateJob delegates to it before the common checks).
  encrypted: (j, errors) => { errors.push(...validateFheJob(j).errors); }
};

/** Privacy checks of a job spec (called by validateJob). */
export function privacyProblems(j: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (j.privacy !== undefined && !PRIVACY_LEVELS.includes(j.privacy as PrivacyLevel)) {
    errors.push(`privacy: one of ${PRIVACY_LEVELS.join(', ')}`);
    return errors;
  }
  const level = levelOf(j);
  if (j.visibility !== VISIBILITY[level]) errors.push(`visibility: must be "${VISIBILITY[level]}" for privacy "${level}"`);
  if (level !== 'fragmented' && j.fragment !== undefined) errors.push('fragment: only for fragmented jobs');
  if (level !== 'private-fleet' && j.fleet !== undefined) errors.push('fleet: only for private-fleet jobs');
  LEVEL_RULES[level](j, errors);
  return errors;
}

/**
 * Checks a fragmented job's inputs before the platform stores them: small, text only, and no personal
 * data pattern left (a sign the customer did not pseudonymize). Returns problems; empty means accepted.
 */
export function fragmentInputProblems(inputs: Array<{ input: string }>, format: FragmentFormat): string[] {
  const p: string[] = [];
  inputs.forEach((x, i) => {
    if (x.input.length > format.max_chars) p.push(`inputs[${i}]: longer than fragment.max_chars (${format.max_chars})`);
    if (/https?:\/\/\S/.test(x.input)) p.push(`inputs[${i}]: contains a URL (pseudonymize URLs before sending)`);
  });
  const found = personalData(inputs, 10);
  for (const f of found) p.push(`inputs[${f.input}]: looks like ${f.kind} (${f.sample}): pseudonymize before sending`);
  return p.slice(0, 20);
}

/** How a private-fleet job's data travels (SPEC §6.5 deployment modes). */
export interface FleetData {
  /** e2e: inputs and results go through PageWatt encrypted with the organization's key. hybrid: tasks carry only URLs; results go to results_url. */
  data: 'e2e' | 'hybrid';
  results_url?: string;
  /**
   * e2e only, opt-in: share of tasks (0–0.5) run on two different devices. PageWatt can't compare ciphertexts,
   * so both encrypted results are kept and the organization compares them after decrypting, in its dashboard.
   * Needs at least two active devices, or those tasks wait.
   */
  duplicate_check?: number;
}

export const ENC_INPUT = /^pwenc:v1:\d{1,6}:[A-Za-z0-9+/]+=*$/;

/**
 * Checks a private-fleet job's inputs and results so the platform never holds private content in
 * clear: e2e inputs must be ciphertext, hybrid inputs only URLs.
 */
export function fleetInputProblems(inputs: Array<{ input: string; title?: string; url?: string }>, f: FleetData): string[] {
  const p: string[] = [];
  inputs.forEach((x, i) => {
    if (f.data === 'e2e' && !ENC_INPUT.test(x.input)) p.push(`inputs[${i}]: must be encrypted with your organization's key (pwenc:v1:…)`);
    if (f.data === 'hybrid' && !isFetchableUrl(x.input)) p.push(`inputs[${i}]: hybrid jobs send only URLs your devices fetch inside your network`);
    if (x.title !== undefined || x.url !== undefined) p.push(`inputs[${i}]: no title or url on private-fleet inputs (they would be stored in clear)`);
  });
  return p.slice(0, 20);
}

/** A private-fleet result as the platform accepts it: ciphertext (e2e) or a bare acknowledgment (hybrid). */
export function fleetOutputOk(output: unknown, f: FleetData): boolean {
  if (typeof output !== 'object' || output === null) return false;
  const o = output as Record<string, unknown>;
  const keys = Object.keys(o);
  if (f.data === 'hybrid') return keys.length === 1 && o.ack === true;
  return keys.length === 1 && typeof o.enc === 'string' && ENC_INPUT.test(o.enc);
}

/** Who asks for work, as far as privacy goes. */
export interface LeaseContext {
  /** Organization whose queue this is (private-fleet jobs live in their organization's fleet queue), or null. */
  queueOrg: string | null;
  /** Organization proven by a valid, device-bound fleet token, or null for an anonymous visitor. */
  fleetOrg: string | null;
  /** The device can run the FHE runtime (device.fhe: WebAssembly exception handling, exnref). */
  encrypted?: boolean;
}

/** The lease filter: may this device receive tasks of a job at this level? */
export function canLease(level: PrivacyLevel, ctx: LeaseContext): boolean {
  switch (level) {
    case 'open': case 'fragmented': return true;
    case 'private-fleet': return !!ctx.fleetOrg && !!ctx.queueOrg && ctx.fleetOrg === ctx.queueOrg;
    // Any consenting browser that can run the FHE runtime (WASM exception handling); it never sees plaintext.
    case 'encrypted': return ctx.encrypted === true;
  }
}
