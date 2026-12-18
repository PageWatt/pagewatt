import { describe, expect, it } from 'vitest';
import { greeting } from '../src/greeting.ts';

describe('greeting', () => {
  const at = (h: number) => new Date(2026, 11, 18, h, 30);
  it('follows the time of day, with the name when there is one', () => {
    expect(greeting('the operator', at(8), 0)).toBe('Good morning, the operator');
    expect(greeting('the operator', at(14), 0)).toBe('Good afternoon, the operator');
    expect(greeting(null, at(20), 0)).toBe('Good evening');
    expect(greeting('the operator', at(2), 0)).toBe('Working late, the operator');
  });
  it('sometimes says welcome back or hello instead', () => {
    expect(greeting('the operator', at(8), 0.7)).toBe('Welcome back, the operator');
    expect(greeting('the operator', at(8), 0.99)).toBe('Hello, the operator');
  });
});
