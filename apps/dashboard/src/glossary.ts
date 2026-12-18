// Plain-words explanations of PageWatt's units, shown on hover or focus wherever a unit appears in the dashboard.
// The same words are on pagewatt.com/docs/glossary/. Keep both in step.

export const GLOSSARY = {
  'reference-hour': 'A standard unit of GPU work: what a typical laptop graphics chip (Intel Iris Xe class) does in one hour. Faster devices do more than one reference hour in an hour of real time. Prices for selling capacity are per reference hour.',
  credit: '1 credit = 1 reference second, a standard unit of GPU work. Credits are earned when your readers help other sites and spent on outside help for your jobs. They are not money and cannot be transferred.',
  'market-unit': 'What a market prices: 1M tokens for text embeddings (about 750,000 words), 1 hour of audio for transcription, 1M characters for other text tasks, 1,000 images for image tasks.',
  'clearing-price': 'The single price at which the last auction matched buyers and sellers. Every seller is paid it, never less than their own lowest price; every buyer pays it, never more than their max price.',
  'double-checked': 'Part of the work is done twice by different browsers, or checked against known answers, to catch wrong or fake results.'
} as const;
export type Term = keyof typeof GLOSSARY;

const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** A word with its explanation on hover and keyboard focus, plus a link to the docs glossary. */
export function term(key: Term, label: string): string {
  const text = escAttr(GLOSSARY[key]);
  return `<span class="term" tabindex="0" aria-describedby="tip-${key}">${label}<span class="term-tip" role="tooltip" id="tip-${key}">${text} <a href="https://pagewatt.com/docs/glossary/#${key}" target="_blank" rel="noopener">Glossary</a></span></span>`;
}
