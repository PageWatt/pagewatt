// Fixed bench inputs, identical on every device so runs compare.
// Text is original (written for the bench). Audio is a public-domain US government recording.

export const SENTENCES = [
  'The harbor opens before dawn, when the first boats return with nets heavy from the outer reef.',
  'A small library in the hills keeps its catalog on index cards, sorted by a retired schoolteacher.',
  'Engineers measured the bridge every spring and found it had moved a few millimeters toward the river.',
  'The recipe calls for slow heat, patience, and onions cooked until they turn the color of old brass.',
  'In the archive, letters from the eighteen hundreds describe storms that arrived without any warning.',
  'Solar panels on the school roof now cover most of the electricity used during daylight hours.',
  'The orchestra rehearsed the final movement twice, slowing the tempo where the strings had rushed.',
  'Farmers in the valley rotate beans and maize to keep the soil from losing its nitrogen.',
  'A new train line cut the commute in half, and rents near the stations rose within a year.',
  'The museum restored a mural that had been hidden for decades behind a layer of white paint.',
  'Volunteers counted migrating birds from a ridge, logging each flock in a shared notebook.',
  'Coffee prices climbed after a dry season reduced the harvest across several growing regions.',
  'The clockmaker explained that most failures come from dust, not from broken parts.',
  'Students built a weather station from spare parts and posted the readings online every hour.',
  'A ferry schedule printed in three languages hangs beside the ticket window at the pier.',
  'Researchers found that the old forest stored more carbon in its soil than in its trees.',
  'The town council debated for months before approving a single protected bicycle lane.',
  'Bakers start the dough the night before so the bread has time to develop its flavor.',
  'A lighthouse keeper once recorded every passing ship, a log that now helps historians.',
  'The startup moved its servers to a region with cheaper power and cooler nights.',
  'Old maps show a coastline that has since shifted inland by nearly a kilometer.',
  'The marathon route follows the river, then climbs a long hill that breaks many runners.',
  'Translators argued over a single word that carried both a legal and a poetic meaning.',
  'A community garden turned an empty lot into a place where neighbors finally met.',
  'The telescope captured faint light that left its source before the Earth had formed.',
  'Shipping containers stacked at the port are tracked by sensors reporting their position.',
  'The chess club meets on Thursdays, and the youngest member is also the strongest player.',
  'Market traders adjust prices by midday, depending on how much fruit remains unsold.',
  'An apprentice learns to read the grain of the wood before touching a single tool.',
  'The festival closes with lanterns released over the water just after sunset.'
];

/** Same generator and seed as bench/compute-bench.html, so results stay comparable. */
export function makeCorpus(n: number, minS: number, spanS: number): string[] {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const k = minS + Math.floor(rnd() * spanS), parts: string[] = [];
    for (let j = 0; j < k; j++) parts.push(SENTENCES[Math.floor(rnd() * SENTENCES.length)]!);
    out.push(parts.join(' '));
  }
  return out;
}

/** Long passages (embeddings, classification) and short ones (generation tasks, which are slow per input). */
export const TEXT_CORPUS = { long: makeCorpus(256, 6, 4), short: makeCorpus(256, 1, 2) };

const LONG_TEXT_TASKS = new Set(['feature-extraction', 'text-classification', 'token-classification', 'zero-shot-classification', 'question-answering', 'fill-mask']);
export const benchTexts = (task: string) => (LONG_TEXT_TASKS.has(task) ? TEXT_CORPUS.long : TEXT_CORPUS.short);

const IMG = 'https://huggingface.co/datasets/Xenova/transformers.js-docs/resolve/main/';
/** Public sample photos of animals, objects and places (no identifiable people). */
export const IMAGE_SAMPLES = [
  { url: IMG + 'cats.jpg', alt: 'Two cats on a pink blanket with remotes' },
  { url: IMG + 'savanna.jpg', alt: 'Giraffes and zebras on a savanna' },
  { url: IMG + 'tiger.jpg', alt: 'A tiger' },
  { url: IMG + 'corgi.jpg', alt: 'A corgi' },
  { url: IMG + 'butterfly.jpg', alt: 'A butterfly' },
  { url: IMG + 'house.jpg', alt: 'A house' },
  { url: IMG + 'airport.jpg', alt: 'Planes at an airport' },
  { url: IMG + 'city-streets.jpg', alt: 'A city street' }
];

/** Ten varied sentences for text quality checks (same as the first bench, so translation verdicts compare). */
export const TEXT_SAMPLES = [
  'The harbor opens before dawn, when the first boats return with nets heavy from the outer reef.',
  'Click "Save" before closing the window, or your changes will be lost.',
  'The central bank kept interest rates unchanged at 4.25%, citing persistent inflation in services.',
  "She told him she'd rather walk home than wait another hour for the bus.",
  'Our new API lets developers fetch real-time data with a single request.',
  "It's raining cats and dogs, so the match has been postponed until next Saturday.",
  'Please return the signed form by March 3, 2027; late submissions cannot be accepted.',
  "The novel's narrator, unreliable and charming, slowly reveals that he was never on the ship at all.",
  'Wikipedia is a free online encyclopedia that anyone can edit.',
  "If the server doesn't respond within thirty seconds, the browser retries the request automatically."
];

/** President Kennedy's 1961 inaugural address excerpt (public domain), 11 s. */
export const AUDIO_SAMPLE = {
  url: 'https://huggingface.co/datasets/Xenova/transformers.js-docs/resolve/main/jfk.wav',
  reference: 'And so my fellow Americans, ask not what your country can do for you, ask what you can do for your country.',
  credit: 'John F. Kennedy, inaugural address, 1961 (public domain)'
};

/** Bench audio tasks: the clip repeated to fill one 22-second chunk, under Whisper's 30 s window. */
export function audioChunks(clip: Float32Array, repeats = 2, count = 16): Float32Array[] {
  const chunk = new Float32Array(clip.length * repeats);
  for (let i = 0; i < repeats; i++) chunk.set(clip, i * clip.length);
  return Array.from({ length: count }, () => chunk);
}

/**
 * Prompt over pages (preset "generate"): six short web pages written for the bench (original text,
 * free to use), each with the topic label a correct classifier gives (for the classify example job:
 * history, science, literature, travel, politics, other). About 900–1,400 characters each.
 */
export const GENERATE_PAGES: Array<{ title: string; url: string; label: string; text: string }> = [
  { title: 'How the Lighthouse at Alexandria Fell', url: 'https://bench.pagewatt.com/pages/pharos', label: 'history',
    text: 'The Pharos of Alexandria was built in the third century BC on a small island facing the harbor of Alexandria, in Egypt. For centuries it was one of the tallest structures made by people, and sailors could see its fire from far out at sea. Ancient writers describe three stages: a square base, an octagonal middle and a round top where the fire burned. Earthquakes in the tenth and fourteenth centuries damaged it badly, and by the fifteenth century its stones had been reused to build a fort on the same spot. Divers have since found blocks and statues on the sea floor near the fort. Historians still argue about its exact height; most estimates fall between 100 and 130 meters.' },
  { title: 'Why the Sky Is Blue', url: 'https://bench.pagewatt.com/pages/blue-sky', label: 'science',
    text: 'Sunlight contains every color of visible light. When it enters the atmosphere, it meets molecules of nitrogen and oxygen that are much smaller than the wavelength of the light. These molecules scatter short wavelengths, blue and violet, far more strongly than long ones like red. This effect is called Rayleigh scattering, and its strength grows with the fourth power of the frequency. Blue light is therefore scattered across the whole sky and reaches our eyes from every direction. Violet is scattered even more, but the Sun emits less of it and our eyes are less sensitive to it, so the sky looks blue rather than violet. At sunset, light crosses much more air, most blue is scattered away, and the reds and oranges remain.' },
  { title: 'A Short Guide to Reading Moby-Dick', url: 'https://bench.pagewatt.com/pages/moby-dick', label: 'literature',
    text: 'Herman Melville published Moby-Dick in 1851, and it sold poorly in his lifetime. Today it is read as one of the great American novels. The story is narrated by Ishmael, a sailor who joins the whaling ship Pequod, commanded by Captain Ahab, whose only aim is revenge on the white whale that took his leg. Many first-time readers are surprised by the long chapters on whale anatomy, ropes and the business of whaling. A good approach is to read those chapters lightly the first time and to focus on Ishmael, Queequeg and Ahab. The novel rewards rereading: its humor, its shifts of style and its questions about obsession and nature become clearer the second time.' },
  { title: 'Two Days in Porto on a Budget', url: 'https://bench.pagewatt.com/pages/porto', label: 'travel',
    text: 'Porto is a compact city that rewards walking, so comfortable shoes matter more than a transport pass. Start at the Ribeira district on the river, then cross the upper deck of the Dom Luís I bridge on foot for the view. On the other side, several port wine cellars offer short tours; prices vary, and the smaller houses are often cheaper and less crowded. For lunch, look for a prato do dia, a fixed daily dish served in neighborhood restaurants at a modest price. On the second day, take the old tram along the river to Foz, where the river meets the Atlantic, and walk back along the waterfront at sunset. Book a room away from the river if you want to save money; the hills are steep but the city is small.' },
  { title: 'What a Parliamentary Recess Means', url: 'https://bench.pagewatt.com/pages/recess', label: 'politics',
    text: 'A recess is a period when a parliament does not sit. Members do not vote on laws during that time, but their work continues: they meet people in their constituencies, prepare future bills and take part in committee visits. Recesses usually follow a fixed calendar, with long breaks in summer and shorter ones around holidays. In some countries, the government can recall parliament during a recess if an urgent matter arises, such as a crisis that needs a vote. Critics sometimes describe long recesses as holidays for politicians, while defenders argue that time spent in constituencies is part of the job. The rules that decide who can end a recess early are a good example of how procedure shapes power.' },
  { title: 'How to Descale an Electric Kettle', url: 'https://bench.pagewatt.com/pages/kettle', label: 'other',
    text: 'In areas with hard water, a white crust of limescale builds up inside kettles. It is harmless but slows heating and leaves flakes in drinks. To remove it, fill the kettle halfway with equal parts water and white vinegar, or use the juice of two lemons with water. Bring it to the boil, switch it off and leave it to stand for an hour. Pour the liquid away, scrub any remaining spots gently with a soft brush, then rinse and boil fresh water two or three times to remove the taste. Never use a metal scourer on the heating plate. Doing this once a month in hard-water areas keeps the kettle working well and saves energy.' }
];
