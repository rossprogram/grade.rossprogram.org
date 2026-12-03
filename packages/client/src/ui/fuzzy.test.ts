import { describe, expect, it } from 'vitest';
import { fuzzyRank } from './fuzzy.ts';

const bank = [
  { body: 'Check your base case at $n = 0$.', uses: 6 },
  { body: 'Nice: try it without induction, using $8 \\equiv 1 \\pmod 7$.', uses: 4 },
  { body: 'Where did you use that $p$ is prime?', uses: 2 },
];

describe('fuzzyRank', () => {
  it('returns the most used first for an empty query', () => {
    expect(fuzzyRank(bank, '  ').map((b) => b.uses)).toEqual([6, 4, 2]);
  });
  it('needs every word, ignoring case and backslashes', () => {
    expect(fuzzyRank(bank, 'BASE case').map((b) => b.uses)).toEqual([6]);
    expect(fuzzyRank(bank, 'equiv pmod').map((b) => b.uses)).toEqual([4]);
    expect(fuzzyRank(bank, 'base prime')).toEqual([]);
  });
  it('accepts abbreviations as subsequences, below exact matches', () => {
    expect(fuzzyRank(bank, 'indctn').map((b) => b.uses)).toEqual([4]);
    expect(fuzzyRank([...bank, { body: 'prm', uses: 9 }], 'prime').map((b) => b.uses)).toEqual([2]);
  });
});
