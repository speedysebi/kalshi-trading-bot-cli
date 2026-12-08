import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { callKalshiApi, KalshiApiError } from '../api.js';
import type { V2OrderBody } from '../orders-v2.js';
import { closeDb, getDb } from '../../../db/index.js';

// These tests cover submission and reconciliation, not the mandate. The real
// mandate reads ~/.kalshi-bot/config.json, so stub it out: otherwise the
// operator's kill switch (or a missing config on CI) decides the result.
// Mandate behaviour is covered in risk/__tests__ with an isolated HOME.
const realMandate = await import('../../../risk/mandate.js');
mock.module('../../../risk/mandate.js', () => ({ ...realMandate, enforceMandate: () => {} }));
const { AmbiguousOrderSubmissionError, batchCreateOrdersV2, findOrdersByClientIds, placeOrderV2 } =
  await import('../orders-v2.js');

const originalFetch = globalThis.fetch;
const originalKey = process.env.KALSHI_API_KEY;
const originalPrivateKey = process.env.KALSHI_PRIVATE_KEY;
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  type: 'pkcs8', format: 'pem',
}).toString();

function stubFetch(handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): void {
  globalThis.fetch = handler as typeof fetch;
}

beforeEach(() => {
  getDb(':memory:');
  process.env.KALSHI_API_KEY = 'test-key';
  process.env.KALSHI_PRIVATE_KEY = privateKey;
});

afterEach(() => {
  closeDb();
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.KALSHI_API_KEY;
  else process.env.KALSHI_API_KEY = originalKey;
  if (originalPrivateKey === undefined) delete process.env.KALSHI_PRIVATE_KEY;
  else process.env.KALSHI_PRIVATE_KEY = originalPrivateKey;
});

const order: V2OrderBody = {
  ticker: 'KX-TEST', side: 'bid', count: '1.00', price: '0.5000',
  time_in_force: 'good_till_canceled', self_trade_prevention_type: 'taker_at_cross',
  client_order_id: 'intent-123',
};

describe('uncertain order submission', () => {
  test.each([429, 503])('does not retry POST after HTTP %i', async (status) => {
    let calls = 0;
    stubFetch(async () => {
      calls++;
      return new Response('uncertain', { status });
    });
    await expect(callKalshiApi('POST', '/portfolio/events/orders', { body: order as unknown as Record<string, unknown> }))
      .rejects.toBeInstanceOf(KalshiApiError);
    expect(calls).toBe(1);
  });

  test('does not retry POST after a lost acknowledgement', async () => {
    let calls = 0;
    stubFetch(async () => { calls++; throw new TypeError('connection closed'); });
    await expect(callKalshiApi('POST', '/portfolio/events/orders', { body: order as unknown as Record<string, unknown> }))
      .rejects.toThrow('connection closed');
    expect(calls).toBe(1);
  });

  test('reconciliation finds a client order ID on later pages', async () => {
    const cursors: string[] = [];
    stubFetch(async (input) => {
      const url = new URL(String(input));
      cursors.push(url.searchParams.get('cursor') ?? '');
      const body = cursors.length === 1
        ? { orders: [{ client_order_id: 'other', order_id: 'o1' }], cursor: 'next' }
        : { orders: [{ client_order_id: 'intent-123', order_id: 'o2' }], cursor: '' };
      return Response.json(body);
    });
    const found = await findOrdersByClientIds([order]);
    expect(found.get('intent-123')?.order_id).toBe('o2');
    expect(cursors).toEqual(['', 'next']);
  });

  test('batch 201 with an unresolved entry remains ambiguous', async () => {
    let posts = 0;
    stubFetch(async (_input, init) => {
      if (init?.method === 'POST') {
        posts++;
        return Response.json({ orders: [{ error: { code: 'timeout', message: 'unknown' } }] }, { status: 201 });
      }
      return Response.json({ orders: [], cursor: '' });
    });
    await expect(batchCreateOrdersV2([order])).rejects.toBeInstanceOf(AmbiguousOrderSubmissionError);
    expect(posts).toBe(1);
  });

  test('batch 201 recovers a committed entry by client ID', async () => {
    stubFetch(async (_input, init) => init?.method === 'POST'
      ? Response.json({ orders: [{ error: { code: 'timeout', message: 'unknown' } }] }, { status: 201 })
      : Response.json({ orders: [{ client_order_id: 'intent-123', order_id: 'accepted', fill_count_fp: '0.25', remaining_count_fp: '0.75' }], cursor: '' }));
    const result = await batchCreateOrdersV2([order]);
    expect((result.orders as Array<Record<string, unknown>>)[0]).toMatchObject({
      order_id: 'accepted', fill_count: '0.25', remaining_count: '0.75',
    });
  });

  test('single create recovers after lost acknowledgement without resending', async () => {
    let posts = 0;
    stubFetch(async (_input, init) => {
      if (init?.method === 'POST') {
        posts++;
        throw new TypeError('connection closed');
      }
      return Response.json({ orders: [{ client_order_id: 'intent-123', order_id: 'accepted', fill_count_fp: '1.00', remaining_count_fp: '0.00' }], cursor: '' });
    });
    const result = await placeOrderV2(order);
    expect(result).toMatchObject({ order_id: 'accepted', fill_count: '1.00', remaining_count: '0.00' });
    expect(posts).toBe(1);
  });
});
