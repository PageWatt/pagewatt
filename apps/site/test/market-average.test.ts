import { describe, expect, it } from 'vitest';
import { tradedAverage } from '../../../packages/design/market-charts.ts';

describe('market average price', () => {
  it('leaves out hours without trades and work at a price of zero', () => {
    const hour = (seconds: number, usd: number) => ({ referenceSeconds: seconds, usd });
    // 1 reference hour at $0.25 and 1 at $0.20; an empty hour and free work are ignored.
    expect(tradedAverage([hour(3600, 0.25), hour(0, 0), hour(3600, 0.2), hour(1800, 0)])).toBeCloseTo(0.225);
    expect(tradedAverage([hour(0, 0)])).toBeNull();
  });
});
