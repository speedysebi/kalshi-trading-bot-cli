import { describe, expect, test } from 'bun:test';
import { createDb } from '../index.js';
import { logTrade } from '../trades.js';

// analyze logs trades for orders that booked no local position (an unfilled
// maker order, or a sell with no matching local row). trades.position_id
// references positions with foreign keys on, so it must be null, not ''.
describe('logTrade without a local position', () => {
  const base = {
    order_id: 'ord-1',
    ticker: 'KX-TEST',
    action: 'buy',
    side: 'yes',
    size: 5,
    price: 40,
    fill_status: 'resting',
    created_at: 0,
  };

  test('accepts a null position_id', () => {
    const db = createDb(':memory:');
    expect(() => logTrade(db, { ...base, trade_id: 't-null', position_id: null })).not.toThrow();
  });

  test("rejects an empty-string position_id (the bug this guards against)", () => {
    const db = createDb(':memory:');
    expect(() => logTrade(db, { ...base, trade_id: 't-empty', position_id: '' })).toThrow();
  });
});
