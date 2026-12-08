import { describe, expect, test } from 'bun:test';
import { computeMetrics } from '../metrics.js';
import { formatBacktestHuman } from '../renderer.js';
import type { BacktestResult } from '../types.js';

function emptyResult(subscriptionNotice?: string): BacktestResult {
  return {
    ...computeMetrics([]),
    days: 15,
    signals_dropped_no_volume: 0,
    universe_source: 'api',
    universe_size: 0,
    universe_description: 'test universe',
    fee_model: 'none',
    execution_assumption: 'assumed_fill_at_snapshot_market_probability',
    flat_bet_pnl_net: 0,
    flat_bet_roi_net: 0,
    subscription_notice: subscriptionNotice,
  };
}

describe('backtest execution assumption', () => {
  test('labels assumed fills even when no data is available', () => {
    const result = emptyResult();
    const output = formatBacktestHuman(result);
    expect(output).toContain('Execution: assumed fill at Octagon snapshot market probability');
    expect(output).toContain('no/partial fills not modeled');
    expect(JSON.parse(JSON.stringify(result)).execution_assumption).toBe('assumed_fill_at_snapshot_market_probability');
  });

  test('labels assumed fills before a subscription notice', () => {
    const output = formatBacktestHuman(emptyResult('Subscription required'));
    expect(output.indexOf('Execution:')).toBeLessThan(output.indexOf('Subscription required'));
  });
});
