import { describe, expect, test } from 'bun:test';
import { estimateFeePerContract } from '../fees.js';

describe('estimateFeePerContract', () => {
  test('peaks at 50¢ with the 0.07 taker rate', () => {
    expect(estimateFeePerContract(0.5, 0.07)).toBeCloseTo(0.0175, 10);
  });

  test('is symmetric between a price and its complement', () => {
    expect(estimateFeePerContract(0.95, 0.07)).toBeCloseTo(estimateFeePerContract(0.05, 0.07), 10);
    expect(estimateFeePerContract(0.95, 0.07)).toBeCloseTo(0.003325, 10);
  });

  test('returns 0 for out-of-range prices, zero rate or non-finite input', () => {
    expect(estimateFeePerContract(0, 0.07)).toBe(0);
    expect(estimateFeePerContract(1, 0.07)).toBe(0);
    expect(estimateFeePerContract(0.5, 0)).toBe(0);
    expect(estimateFeePerContract(Number.NaN, 0.07)).toBe(0);
    expect(estimateFeePerContract(0.5, Number.NaN)).toBe(0);
  });
});
