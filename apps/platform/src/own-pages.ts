/** PageWatt's own selling sites, listed on the market page: anyone can open them and lend, which takes open bids. */
/**
 * PageWatt's own website has no jobs of its own: its readers, when they agree, take the waiting work of these demo
 * sites (only the jobs those sites' own readers could take, which the banner lists). Recorded as platform work.
 * When that work is done, it sells on the market like the demo sites (its house ask in apps/demos/scripts/jobs.ts).
 */
export const HELPS: Record<string, string[]> = { 'pagewatt-com': ['artworks-pagewatt-com', 'space-images-pagewatt-com'] };

export const OWN_PAGES: Record<string, { name: string; url: string }> = {
  'pagewatt-com': { name: 'PageWatt website', url: 'https://pagewatt.com/' },
  'demo-pagewatt-com': { name: "Aesop's Fables", url: 'https://demo.pagewatt.com/' },
  'tales-pagewatt-com': { name: "Grimms' Fairy Tales", url: 'https://tales.pagewatt.com/' },
  'poems-pagewatt-com': { name: 'Poems by Emily Dickinson', url: 'https://poems.pagewatt.com/' },
  'candle-pagewatt-com': { name: 'The Chemical History of a Candle', url: 'https://candle.pagewatt.com/' },
  'audiobooks-pagewatt-com': { name: 'Audiobooks with transcripts', url: 'https://audiobooks.pagewatt.com/' },
  'space-images-pagewatt-com': { name: 'Space images, described', url: 'https://space-images.pagewatt.com/' },
  'artworks-pagewatt-com': { name: 'Artworks, described', url: 'https://artworks.pagewatt.com/' },
  'wordpress-pagewatt-com': { name: 'Walden, a WordPress site', url: 'https://wordpress.pagewatt.com/' },
  'wiki-pagewatt-com': { name: 'The sea and its lights, a MediaWiki wiki', url: 'https://wiki.pagewatt.com/' }
};
