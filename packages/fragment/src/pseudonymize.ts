// Pseudonymizer for the fragmented privacy level (SPEC.md §6.5). Runs on the customer's side only:
// the mapping from placeholders back to real values never leaves the customer.
//
// What it replaces, in this order: URLs, emails, IBANs, card numbers, phone numbers (the spec's
// personal data patterns), the customer's own entity list, organization names (capitalized words
// followed by Inc, Ltd, SA, GmbH…), people after a title (Mr, Dr, Mme…), runs of capitalized words,
// single capitalized words inside a sentence, known name parts anywhere, acronyms, and numbers.
//
// Limits (also in the docs): names are found by heuristics, not a language model. It misses lowercase
// names and names at the start of a sentence that appear nowhere else; it also replaces harmless
// capitalized words (places, products), which costs some quality. The customer's entity list is the
// reliable way to cover the names that matter.

import { PERSONAL_PATTERNS } from '@pagewatt/spec';

export type Kind = 'NAME' | 'PERSON' | 'ORG' | 'EMAIL' | 'PHONE' | 'IBAN' | 'CARD' | 'URL' | 'NUM' | 'ENTITY';

/** Placeholder ↔ original value, for one document. Keep it on your side. */
export interface Mapping {
  /** "[NAME_1]" → "Marie Curie" */
  values: Record<string, string>;
  /** Next number per kind. */
  next: Partial<Record<Kind, number>>;
}

export interface PseudoOptions {
  /** Names and terms you know are sensitive (people, clients, projects). Matched case-insensitively, whole words. */
  entities?: Array<string | { text: string; kind?: 'PERSON' | 'ORG' | 'ENTITY' }>;
  /** Capitalized words that must stay (e.g. your product's name). */
  keep?: string[];
  /** Replace numbers (default true). */
  numbers?: boolean;
  /** Detect names with heuristics (default true). */
  names?: boolean;
}

export const newMapping = (): Mapping => ({ values: {}, next: {} });

// Words that start with a capital for grammar, not because they are names (EN and FR).
const STOP = new Set(`I A An The This That These Those It Its He She We They You Your Our My His Her Their There Here
Then When Where What Why How Who Which If But And Or So As At By For From In Into Of On To With Without After Before
During Since Until While Also However Although Because Yes No Not All Any Some Each Every Many Most Other Such
Dear Hello Hi Thanks Thank Regards Best Please Note See Page Chapter Section Table Figure Mr Mrs Ms Dr Prof Sir
Monday Tuesday Wednesday Thursday Friday Saturday Sunday January February March April May June July August
September October November December
Le La Les Un Une Des Du De Il Elle Ils Elles Nous Vous Je Tu On Ce Cet Cette Ces Mon Ma Mes Son Sa Ses Notre Votre
Leur Leurs Et Ou Mais Donc Car Ni Si Quand Comme Dans Par Pour Sur Sous Avec Sans Chez Entre Vers Depuis Pendant
Après Avant Selon Bonjour Merci Cordialement Madame Monsieur Mademoiselle Mme Mlle Me Maître
Lundi Mardi Mercredi Jeudi Vendredi Samedi Dimanche Janvier Février Mars Avril Mai Juin Juillet Août Septembre
Octobre Novembre Décembre`.split(/\s+/));
// Acronyms that are not names.
const STOP_ACRONYMS = new Set(['AI', 'API', 'PDF', 'HTML', 'URL', 'CEO', 'CTO', 'CFO', 'HR', 'IT', 'OK', 'TV', 'PS', 'NB', 'FAQ', 'GPU', 'CPU', 'USB', 'EU', 'UE', 'UN', 'AM', 'PM', 'TVA', 'VAT']);

const WORD = `\\p{Lu}[\\p{L}'’-]*\\p{L}`;
const PARTICLE = "(?:de|du|des|da|di|van|von|der|den|le|la|el|al|bin|ben)";
const NAME_RUN = `${WORD}(?:\\s+(?:${PARTICLE}\\s+)?${WORD})+`;
const ORG_SUFFIX = '(?:Inc|Ltd|LLC|LLP|Corp|Corporation|GmbH|AG|SA|SAS|SARL|SE|NV|BV|plc|Group|Groupe|Bank|Banque|Holdings?|Partners|Associates|Foundation|Fondation|University|Université)\\.?';
const TITLE = '(?:Mr|Mrs|Ms|Mx|Dr|Prof|Sir|Dame|Lord|Lady|M|Mme|Mlle|Me|Maître|Madame|Monsieur|Docteur|Professeur)\\.?';
const KINDS = 'NAME|PERSON|ORG|EMAIL|PHONE|IBAN|CARD|URL|NUM|ENTITY';
const PH = new RegExp(`\\[(?:${KINDS})_\\d{1,5}\\]`, 'g');

type Segment = { t: string; ph: boolean };

function place(map: Mapping, kind: Kind, value: string): string {
  const v = value.trim();
  for (const [ph, orig] of Object.entries(map.values)) if (orig === v) return ph;
  const n = map.next[kind] = (map.next[kind] ?? 0) + 1;
  const ph = `[${kind}_${n}]`;
  map.values[ph] = v;
  return ph;
}

/**
 * Applies a rule to the parts of the text that are not placeholders yet. fn returns the replacement,
 * or null to keep the match. A named group "pre" is context: it stays as it is.
 */
function apply(segs: Segment[], re: RegExp, fn: (m: RegExpExecArray) => string | null): Segment[] {
  const out: Segment[] = [];
  for (const s of segs) {
    if (s.ph) { out.push(s); continue; }
    let last = 0;
    re.lastIndex = 0;
    for (let m = re.exec(s.t); m; m = re.exec(s.t)) {
      if (m[0] === '') { re.lastIndex++; continue; }
      const r = fn(m);
      if (r === null) continue;
      const pre = m.groups?.pre ?? '';
      if (m.index + pre.length > last) out.push({ t: s.t.slice(last, m.index + pre.length), ph: false });
      out.push({ t: r, ph: true });
      // Trailing spaces a pattern swallowed (card numbers) stay text.
      const tail = /\s*$/.exec(m[0])![0];
      if (tail) out.push({ t: tail, ph: false });
      last = m.index + m[0].length;
    }
    if (last < s.t.length) out.push({ t: s.t.slice(last), ph: false });
  }
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const words = (s: string) => s.split(/\s+/).filter(Boolean);

/**
 * Replaces sensitive values with placeholders like [NAME_2]. Pass the same mapping for every part of
 * one document so a value always gets the same placeholder.
 */
export function pseudonymize(text: string, opts: PseudoOptions = {}, map: Mapping = newMapping()): { text: string; map: Mapping } {
  const { EMAIL, PHONE, CARD, IBAN, luhn, ibanOk } = PERSONAL_PATTERNS;
  const keep = new Set((opts.keep ?? []).map(k => k.toLowerCase()));
  const isKept = (s: string) => keep.has(s.toLowerCase());
  // Placeholders already in the text are left alone.
  let segs: Segment[] = [];
  {
    let last = 0; PH.lastIndex = 0;
    for (let m = PH.exec(text); m; m = PH.exec(text)) {
      if (m.index > last) segs.push({ t: text.slice(last, m.index), ph: false });
      segs.push({ t: m[0], ph: true }); last = m.index + m[0].length;
    }
    if (last < text.length) segs.push({ t: text.slice(last), ph: false });
  }

  segs = apply(segs, /\b(?:https?:\/\/|www\.)[^\s<>"')\]]*[^\s<>"')\].,;:!?]/gi, m => place(map, 'URL', m[0]));
  segs = apply(segs, new RegExp(EMAIL.source, 'g'), m => place(map, 'EMAIL', m[0]));
  segs = apply(segs, new RegExp(IBAN.source, 'g'), m => ibanOk(m[0]) ? place(map, 'IBAN', m[0]) : null);
  segs = apply(segs, new RegExp(CARD.source, 'g'), m => { const d = m[0].replace(/\D/g, ''); return d.length >= 13 && luhn(d) ? place(map, 'CARD', m[0]) : null; });
  segs = apply(segs, new RegExp(PHONE.source, 'g'), m => m[0].replace(/\D/g, '').length >= 9 ? place(map, 'PHONE', m[0]) : null);

  // The customer's list: longest first, so "Acme Bank" wins over "Acme".
  const list = (opts.entities ?? []).map(e => typeof e === 'string' ? { text: e, kind: 'ENTITY' as Kind } : { text: e.text, kind: (e.kind ?? 'ENTITY') as Kind })
    .filter(e => e.text.trim().length > 1).sort((a, b) => b.text.length - a.text.length);
  for (const e of list) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(e.text.trim()).replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`, 'giu');
    segs = apply(segs, re, m => place(map, e.kind, m[0].replace(/\s+/g, ' ')));
  }

  if (opts.names !== false) {
    // Organizations: capitalized words + a legal or institutional suffix.
    segs = apply(segs, new RegExp(`(?:${WORD}[\\s&]+)+${ORG_SUFFIX}(?![\\p{L}])`, 'gu'), m => isKept(m[0]) ? null : place(map, 'ORG', m[0]));
    // People after a title: the title stays, the name goes.
    segs = apply(segs, new RegExp(`(?<pre>(?<![\\p{L}])${TITLE}\\s+)${WORD}(?:\\s+(?:${PARTICLE}\\s+)?${WORD})*`, 'gu'), m => {
      const name = m[0].slice(m.groups!.pre!.length);
      return isKept(name) || STOP.has(name) ? null : place(map, 'PERSON', name);
    });
    // Runs of two or more capitalized words ("Marie Curie", "Banque de France"), leading stop words dropped.
    segs = apply(segs, new RegExp(`(?<pre>(?:(?:${[...STOP].join('|')})\\s+)*)${NAME_RUN}`, 'gu'), m => {
      const name = m[0].slice(m.groups!.pre!.length);
      let ws = words(name);
      while (ws.length && STOP.has(ws[0]!)) ws = ws.slice(1);
      if (ws.length < 2 || ws.every(w => STOP.has(w)) || isKept(name)) return null;
      return name === ws.join(' ') ? place(map, 'NAME', name) : null;
    });
    // Words already found as parts of names (e.g. "Curie" after "Marie Curie").
    const known = new Map<string, string>();
    for (const [ph, v] of Object.entries(map.values)) {
      if (!/^\[(NAME|PERSON|ORG|ENTITY)_/.test(ph)) continue;
      // Each part gets its own placeholder, so restoring gives back exactly what was written.
      if (words(v).length > 1) for (const w of words(v)) if (w.length > 2 && /^\p{Lu}/u.test(w) && !STOP.has(w) && !isKept(w) && !known.has(w)) known.set(w, place(map, 'NAME', w));
    }
    // Single capitalized words inside a sentence (not right after . ! ? : or a quote).
    segs = apply(segs, new RegExp(`(?<pre>(?:[^.!?…:\\s"“«\\n]|^)\\s+)(?<w>${WORD})(?![\\p{L}\\p{N}])`, 'gu'), m => {
      const w = m.groups!.w!;
      if (known.has(w)) return known.get(w)!;
      if (STOP.has(w) || isKept(w)) return null;
      return place(map, 'NAME', w);
    });
    // Known name parts anywhere, including at the start of a sentence.
    for (const [w, ph] of known) segs = apply(segs, new RegExp(`(?<![\\p{L}])${escapeRe(w)}(?![\\p{L}])`, 'gu'), () => ph);
    // Acronyms (ACME, IBM): likely organizations.
    segs = apply(segs, /(?<![\p{L}\p{N}[_])\p{Lu}{2,}(?![\p{L}\p{N}_\]])/gu, m => STOP_ACRONYMS.has(m[0]) || isKept(m[0]) ? null : place(map, 'ORG', m[0]));
  }

  if (opts.numbers !== false)
    segs = apply(segs, /(?<![\p{L}\p{N}_])\d(?:[\d.,:/-]*\d)?(?![\p{L}\p{N}])/gu, m => place(map, 'NUM', m[0]));

  return { text: segs.map(s => s.t).join(''), map };
}

/** Puts the real values back. Tolerates small changes models make to placeholders ("[ NAME_1 ]", "[NAME 1]"). */
export function restoreText(text: string, map: Mapping): string {
  return text.replace(new RegExp(`\\[\\s*(${KINDS})[\\s_]?(\\d{1,5})\\s*\\]`, 'g'), (all, k: string, n: string) => map.values[`[${k}_${n}]`] ?? all);
}
