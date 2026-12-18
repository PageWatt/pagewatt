// Leakage test corpus: invented business text in English and French, with every sensitive value
// annotated as {value|KIND}. All names, numbers and addresses are fictional. Hard cases are on purpose:
// names at the start of a sentence, lowercase names, names that look like words.

import { pseudonymize } from '../src/pseudonymize.ts';

const RAW = [
  'Dear {Mr Thomas Bernard|PERSON}, thank you for your order {48213|NUM} placed on {12/03/2025|NUM}.',
  'The contract with {Northwind Holdings|ORG} was signed by {Laura Chen|PERSON} last week.',
  '{Laura|PERSON} asked whether the {Brightline|ORG} team could deliver before the audit.',
  'Please call me at {+44 20 7946 0958|PHONE} or email {l.chen@northwind.example|EMAIL}.',
  'Payment goes to {FR76 3000 6000 0112 3456 7890 189|IBAN} as agreed.',
  'The card ending {4539 1488 0343 6467|CARD} was declined twice.',
  '{Kowalski|PERSON} reviewed the draft and sent it back to {Amélie Rousseau|PERSON}.',
  'Our supplier {Vexcom|ORG} raised prices by {12|NUM} percent in {Q3|NUM}.',
  'Meeting notes: {Priya Natarajan|PERSON} will lead the migration, with help from {Oskar|PERSON}.',
  'The patient file mentions {Dr Helen Marsh|PERSON} and a follow-up on {2 May|NUM}.',
  'Shipping address: {14 rue des Lilas|NUM}, {69003|NUM} {Lyon|NAME}.',
  'Bonjour {Mme Claire Lefèvre|PERSON}, votre dossier {A-2291|NUM} est complet.',
  'La société {Durand et Fils SARL|ORG} a résilié son abonnement le {3 février|NUM}.',
  '{Jean-Pierre Morel|PERSON} a validé le budget de {45 000|NUM} euros.',
  'Merci de contacter {Sophie|PERSON} au {06 12 34 56 78|PHONE} avant vendredi.',
  'Le rapport de {Banque Arlette|ORG} cite {Marc Dubois|PERSON} comme témoin.',
  'Selon {Hugo|PERSON}, le projet {Héron|ORG} prendra {6|NUM} mois.',
  'Écrivez à {contact@durand-fils.example|EMAIL} pour toute question.',
  '{Moreau|PERSON} a signé pour {Groupe Altis|ORG} le contrat {C-77|NUM}.',
  'The {Zenith|ORG} account manager, {Daniel Okafor|PERSON}, left in {June 2024|NUM}.',
  'We forwarded the complaint from {ana silva|PERSON} to the legal team.',
  'According to {Ruth|PERSON}, the {Halvorsen|ORG} deal is worth {2.4|NUM} million.',
  '{Ingrid Holm|PERSON} and {Felix Braun|PERSON} share the on-call rota.',
  'Invoice {INV-2024-0042|NUM} is attached for {Kestrel Logistics Ltd|ORG}.',
  'The visit at {Saint-Malo|NAME} plant is planned with {Yann Le Gall|PERSON}.',
  'Our lawyer, {Maître Bertrand Roux|PERSON}, sent the notice to {Ostrava Steel|ORG}.',
  '{Tomasz|PERSON} said the {Pelican|ORG} release slipped to week {14|NUM}.',
  'Reach {Ms O’Neill|PERSON} on extension {4471|NUM}.',
  'The board of {Calder University|ORG} approved {Emma Whitfield|PERSON} as dean.',
  'Le client {Ferreira|PERSON} réclame {350|NUM} euros à {Rivage Assurances|ORG}.',
  'From the chat: "{nadia|PERSON} can you check {Gareth|PERSON}\'s numbers?"',
  'Version {3.2.1|NUM} of {Orbitek|ORG} broke the export for {Mrs Patel|PERSON}.'
];

export interface Annotated { text: string; entities: Array<{ value: string; kind: string }> }

export const CORPUS: Annotated[] = RAW.map(r => {
  const entities: Annotated['entities'] = [];
  const text = r.replace(/\{([^|}]+)\|([A-Z]+)\}/g, (_, v: string, k: string) => {
    // A title is context, not the name ("Mr Thomas Bernard" → the name is "Thomas Bernard").
    const value = v.replace(/^(?:Mr|Mrs|Ms|Dr|Mme|Maître)\s+/, '');
    entities.push({ value, kind: k });
    return v;
  });
  return { text, entities };
});

/**
 * Share of annotated entities whose value (or any word of 3+ letters of it, for names) is still
 * readable after pseudonymization. withList: the customer also passes the people and organizations.
 */
export function leakage(withList = false): { total: number; survived: number; rate: number; byKind: Record<string, string>; examples: string[] } {
  let total = 0, survived = 0;
  const kinds: Record<string, { n: number; s: number }> = {};
  const examples: string[] = [];
  const list = withList ? CORPUS.flatMap(c => c.entities.filter(e => e.kind !== 'NUM').map(e => e.value)) : undefined;
  for (const c of CORPUS) {
    const out = pseudonymize(c.text, { entities: list }).text;
    for (const e of c.entities) {
      total++;
      const k = kinds[e.kind] ??= { n: 0, s: 0 };
      k.n++;
      const parts = e.kind === 'NUM' || e.kind === 'PHONE' || e.kind === 'IBAN' || e.kind === 'CARD' || e.kind === 'EMAIL'
        ? [e.value] : e.value.split(/[\s-]+/).filter(w => w.length >= 3);
      const leaked = parts.some(p => out.toLowerCase().includes(p.toLowerCase()));
      if (leaked) { survived++; k.s++; if (examples.length < 10) examples.push(`${e.value} → ${out}`); }
    }
  }
  const byKind = Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, `${v.s}/${v.n}`]));
  return { total, survived, rate: survived / total, byKind, examples };
}

// node packages/fragment/bench/corpus.ts → prints the leakage numbers.
if (typeof process !== 'undefined' && process.argv[1]?.endsWith('corpus.ts')) {
  for (const w of [false, true]) {
    const r = leakage(w);
    console.log(`${w ? 'with entity list' : 'heuristics only'}: ${r.survived}/${r.total} entities survive (${(r.rate * 100).toFixed(1)}%)`, r.byKind);
    for (const e of r.examples) console.log('  ', e);
  }
}
