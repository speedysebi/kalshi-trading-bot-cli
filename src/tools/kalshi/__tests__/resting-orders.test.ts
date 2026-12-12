import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as kalshiApi from '../api.js';
import { listRestingOrders } from '../orders-v2.js';

let spy: ReturnType<typeof spyOn> | null = null;

afterEach(() => {
  spy?.mockRestore();
  spy = null;
});

describe('listRestingOrders', () => {
  test('collects resting orders across pages and asks the API for resting status', async () => {
    const calls: Array<Record<string, unknown> | undefined> = [];
    const pages = [
      { orders: [{ order_id: 'a', status: 'resting' }, { order_id: 'b', status: 'executed' }], cursor: 'next' },
      { orders: [{ order_id: 'c', status: 'resting' }], cursor: '' },
    ];
    spy = spyOn(kalshiApi, 'callKalshiApi').mockImplementation(async (_method, _path, opts) => {
      calls.push((opts as { params?: Record<string, unknown> } | undefined)?.params);
      return pages.shift() as any;
    });

    const resting = await listRestingOrders('KX-TEST');

    expect(resting.map((o) => o.order_id)).toEqual(['a', 'c']);
    expect(calls[0]).toMatchObject({ ticker: 'KX-TEST', status: 'resting' });
    expect(calls[1]).toMatchObject({ cursor: 'next' });
  });

  test('throws when the response has no orders array', async () => {
    spy = spyOn(kalshiApi, 'callKalshiApi').mockImplementation(async () => ({}) as any);
    await expect(listRestingOrders('KX-TEST')).rejects.toThrow('no orders array');
  });

  test('throws on a repeated cursor instead of looping', async () => {
    spy = spyOn(kalshiApi, 'callKalshiApi').mockImplementation(async () => ({ orders: [], cursor: 'same' }) as any);
    await expect(listRestingOrders('KX-TEST')).rejects.toThrow('repeated a cursor');
  });
});
