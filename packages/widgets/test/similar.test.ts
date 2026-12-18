import { describe, expect, it } from 'vitest';
import { parseImageIndex, similarImages } from '../src/similar.ts';

describe('similarImages', () => {
  it('ranks by cosine and skips the image itself and non-vector lines', () => {
    const jsonl = [
      { ref: 'https://x.org/a.jpg', output: [1, 0] },
      { ref: 'https://x.org/b.jpg', output: [0.8, 0.6] },
      { ref: 'https://x.org/c.jpg', output: [0, 1] },
      { ref: 'https://x.org/d.jpg', output: 'not a vector' }
    ].map(x => JSON.stringify(x)).join('\n') + '\n';
    const index = parseImageIndex(jsonl);
    expect(index).toHaveLength(3);
    expect(similarImages(index, 'https://x.org/a.jpg').map(x => [x.url, +x.score.toFixed(2)])).toEqual([['https://x.org/b.jpg', 0.8], ['https://x.org/c.jpg', 0]]);
    expect(similarImages(index, 'https://x.org/zzz.jpg')).toEqual([]);
  });
});
