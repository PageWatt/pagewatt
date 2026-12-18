import { describe, expect, it } from 'vitest';
import { greeting } from '../src/greeting.ts';

describe('greeting', () => {
  const at = (h: number) => new Date(2026, 11, 18, h, 30);
  it('follows the time of day, with the name when there is one', () => {
    expect(greeting('Ada', at(8), 0)).toBe('Good morning, Ada');
    expect(greeting('Ada', at(14), 0)).toBe('Good afternoon, Ada');
    expect(greeting(null, at(20), 0)).toBe('Good evening');
    expect(greeting('Ada', at(2), 0)).toBe('Working late, Ada');
  });
  it('sometimes says welcome back or hello instead', () => {
    expect(greeting('Ada', at(8), 0.7)).toBe('Welcome back, Ada');
    expect(greeting('Ada', at(8), 0.99)).toBe('Hello, Ada');
  });
});
