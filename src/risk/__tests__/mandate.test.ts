import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { orderNotional } from '../mandate';
import type { V2OrderBody } from '../../tools/kalshi/orders-v2';
import { runInIsolatedHome } from '../../__tests__/isolated-home.js';

// appPath() and config.json bind to the process home at import time. Run
// mandate checks in child processes so direct `bun test` cannot read the
// operator's kill switch or alter their config.
function order(over: Partial<V2OrderBody> = {}): V2OrderBody {
  return {
    ticker: 'KX-T', side: 'bid', count: '1.00', price: '0.5000',
    time_in_force: 'good_till_canceled', self_trade_prevention_type: 'taker_at_cross',
    ...over,
  };
}

function runMandateCase(orders: V2OrderBody[], dropLedger = false): { name: string | null; message: string; reasons: string[] } {
  const script = `
    const { setBotSetting } = await import(${JSON.stringify(join(import.meta.dir, '../../utils/bot-config.ts'))});
    const { getDb } = await import(${JSON.stringify(join(import.meta.dir, '../../db/index.ts'))});
    const { enforceMandate } = await import(${JSON.stringify(join(import.meta.dir, '../mandate.ts'))});
    setBotSetting('mandate.kill_switch', 'false');
    const db = getDb(':memory:');
    if (${JSON.stringify(dropLedger)}) db.exec('DROP TABLE settlements');
    let result = { name: null, message: '', reasons: [] };
    try { enforceMandate(${JSON.stringify(orders)}); }
    catch (error) { result = { name: error?.name ?? null, message: error?.message ?? String(error), reasons: error?.reasons ?? [] }; }
    console.log('RESULT' + JSON.stringify(result));
  `;
  return runInIsolatedHome(script);
}

describe('orderNotional', () => {
  test('bid risks price times count', () => {
    expect(orderNotional(order({ count: '10.00', price: '0.4000' }))).toBeCloseTo(4);
  });
  test('ask risks one minus price times count', () => {
    expect(orderNotional(order({ side: 'ask', count: '10.00', price: '0.4000' }))).toBeCloseTo(6);
  });
});

describe('enforceMandate caps', () => {
  test('small order passes default caps', () => {
    expect(runMandateCase([order()]).name).toBeNull();
  });

  test('contract cap violation throws with the ticker named', () => {
    const result = runMandateCase([order({ count: '500.00' })]);
    expect(result.name).toBe('MandateViolation');
    expect(result.reasons.join(' ')).toContain('KX-T');
    expect(result.reasons.join(' ')).toContain('per-order cap');
  });

  test('notional cap violation throws', () => {
    expect(runMandateCase([order({ count: '200.00', price: '0.9900' })]).message).toContain('at risk');
  });

  test('batch: one bad order fails the whole batch', () => {
    expect(runMandateCase([order(), order({ count: '500.00', ticker: 'KX-BAD' })]).message).toContain('KX-BAD');
  });

  test('unavailable settlement ledger blocks an order', () => {
    expect(runMandateCase([order()], true).message).toContain('ledger is unavailable');
  });

  test('invalid price and count block an order', () => {
    expect(runMandateCase([order({ count: 'NaN' })]).message).toContain('invalid order');
    expect(runMandateCase([order({ price: '1.1' })]).message).toContain('invalid order');
    expect(runMandateCase([order({ side: 'unknown' as V2OrderBody['side'] })]).message).toContain('invalid order');
  });

  test('empty batch cannot bypass the order gate', () => {
    expect(runMandateCase([]).message).toContain('empty order batch');
  });
});
