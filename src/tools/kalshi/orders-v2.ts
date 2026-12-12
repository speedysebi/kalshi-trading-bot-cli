/**
 * Kalshi V2 order endpoints (/portfolio/events/orders).
 *
 * The legacy /portfolio/orders endpoints now return
 * 410 Gone (code: deprecated_v1_order_endpoint). V2 quotes everything from
 * the YES side of the single book: `bid` buys YES, `ask` sells YES. Buying
 * NO at p is expressed as selling YES at 1 - p, and vice versa. Counts and
 * prices are fixed-point strings ("10.00", "0.5600").
 *
 * Docs: https://docs.kalshi.com/api-reference/orders/create-order-v2
 */
import { randomUUID } from 'node:crypto';
import { callKalshiApi, KalshiApiError, type KalshiApiResponse } from './api.js';
import { enforceMandate } from '../../risk/mandate.js';

export type V2Side = 'bid' | 'ask';
export type V2TimeInForce = 'fill_or_kill' | 'good_till_canceled' | 'immediate_or_cancel';

export interface V2OrderBody {
  ticker: string;
  side: V2Side;
  count: string;
  price: string;
  time_in_force: V2TimeInForce;
  self_trade_prevention_type: 'taker_at_cross' | 'maker';
  client_order_id?: string;
  post_only?: boolean;
  reduce_only?: boolean;
  expiration_time?: number;
}

export class AmbiguousOrderSubmissionError extends Error {
  constructor(public readonly clientOrderIds: string[], cause: unknown) {
    super(`Order submission acknowledgement is uncertain for client order ID(s): ${clientOrderIds.join(', ')}. Do not resubmit until exchange state is reconciled.`, { cause });
    this.name = 'AmbiguousOrderSubmissionError';
  }
}

function isUncertainSubmission(error: unknown): boolean {
  return !(error instanceof KalshiApiError) || error.statusCode === 429 || error.statusCode >= 500;
}

/** The order list has no client-ID filter; inspect every page for the ticker. */
export async function findOrdersByClientIds(orders: V2OrderBody[]): Promise<Map<string, KalshiApiResponse>> {
  const wanted = new Set(orders.map((order) => order.client_order_id));
  const found = new Map<string, KalshiApiResponse>();
  for (const ticker of new Set(orders.map((order) => order.ticker))) {
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    do {
      const response = await callKalshiApi('GET', '/portfolio/orders', {
        params: { ticker, limit: 1000, cursor },
      });
      if (!Array.isArray(response.orders)) throw new Error('Order reconciliation returned no orders array');
      for (const entry of response.orders) {
        if (typeof entry !== 'object' || entry === null) continue;
        const order = entry as KalshiApiResponse;
        if (typeof order.client_order_id === 'string' && wanted.has(order.client_order_id)
          && typeof order.order_id === 'string' && order.order_id.length > 0) {
          found.set(order.client_order_id, order);
        }
      }
      if (typeof response.cursor !== 'string' || response.cursor.length === 0) break;
      if (seenCursors.has(response.cursor)) throw new Error('Order reconciliation repeated a cursor');
      seenCursors.add(response.cursor);
      cursor = response.cursor;
    } while (true);
  }
  return found;
}

/** Resting (unfilled) orders on a ticker, across all pages. Throws if the list is unusable. */
export async function listRestingOrders(ticker: string): Promise<KalshiApiResponse[]> {
  const resting: KalshiApiResponse[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const response = await callKalshiApi('GET', '/portfolio/orders', {
      params: { ticker, status: 'resting', limit: 1000, cursor },
    });
    if (!Array.isArray(response.orders)) throw new Error('Resting-order lookup returned no orders array');
    for (const entry of response.orders) {
      if (typeof entry !== 'object' || entry === null) continue;
      const order = entry as KalshiApiResponse;
      if (order.status === 'resting') resting.push(order);
    }
    if (typeof response.cursor !== 'string' || response.cursor.length === 0) break;
    if (seenCursors.has(response.cursor)) throw new Error('Resting-order lookup repeated a cursor');
    seenCursors.add(response.cursor);
    cursor = response.cursor;
  } while (true);
  return resting;
}

function withClientId(body: V2OrderBody): V2OrderBody {
  return { ...body, client_order_id: body.client_order_id || randomUUID() };
}

// GET /portfolio/orders uses *_fp names while the V2 create response uses
// fill_count/remaining_count. Preserve both when recovering a lost response.
function recoveredCreateResponse(order: KalshiApiResponse): KalshiApiResponse {
  return {
    ...order,
    fill_count: order.fill_count_fp,
    remaining_count: order.remaining_count_fp,
  };
}

/** Map v1 action/side semantics onto the V2 YES-side book. */
export function toV2Side(action: 'buy' | 'sell', side: 'yes' | 'no'): V2Side {
  // buy yes = bid · sell yes = ask · buy no = sell yes = ask · sell no = bid
  return (action === 'buy') === (side === 'yes') ? 'bid' : 'ask';
}

/** Map a v1 cents price onto the V2 YES-side dollar price. */
export function toV2Price(priceCents: number, side: 'yes' | 'no'): string {
  const yesCents = side === 'yes' ? priceCents : 100 - priceCents;
  return (yesCents / 100).toFixed(4);
}

export function toV2Count(count: number): string {
  return count.toFixed(2);
}

export interface V1OrderIntent {
  ticker: string;
  action: 'buy' | 'sell';
  side: 'yes' | 'no';
  count: number;
  /** Price in cents on the chosen side (1-99). Omit for market orders. */
  priceCents?: number;
  timeInForce?: V2TimeInForce;
  clientOrderId?: string;
  expirationTs?: number;
  /** Reject instead of filling against resting orders (maker-only). Requires priceCents. */
  postOnly?: boolean;
}

/**
 * Build a V2 order body from v1-style intent. Market orders (no priceCents)
 * are emulated as immediate-or-cancel at the worst acceptable price, which
 * matches v1 market-order semantics on a 1-99 cent book.
 */
export function buildV2Order(intent: V1OrderIntent): V2OrderBody {
  const v2side = toV2Side(intent.action, intent.side);
  const isMarket = intent.priceCents === undefined;
  if (intent.postOnly && isMarket) throw new Error('A post-only order needs a limit price');
  const price = isMarket
    ? (v2side === 'bid' ? '0.9900' : '0.0100')
    : toV2Price(intent.priceCents!, intent.side);
  const body: V2OrderBody = {
    ticker: intent.ticker,
    side: v2side,
    count: toV2Count(intent.count),
    price,
    time_in_force: intent.timeInForce ?? (isMarket ? 'immediate_or_cancel' : 'good_till_canceled'),
    self_trade_prevention_type: 'taker_at_cross',
  };
  if (intent.clientOrderId) body.client_order_id = intent.clientOrderId;
  if (intent.expirationTs !== undefined) body.expiration_time = intent.expirationTs;
  if (intent.postOnly) body.post_only = true;
  return body;
}

export async function placeOrderV2(body: V2OrderBody): Promise<KalshiApiResponse> {
  enforceMandate([body]);
  const identified = withClientId(body);
  try {
    return await callKalshiApi('POST', '/portfolio/events/orders', { body: identified as unknown as Record<string, unknown> });
  } catch (error) {
    if (!isUncertainSubmission(error)) throw error;
    try {
      const found = await findOrdersByClientIds([identified]);
      const order = found.get(identified.client_order_id!);
      if (order) return recoveredCreateResponse(order);
    } catch (lookupError) {
      throw new AmbiguousOrderSubmissionError([identified.client_order_id!], lookupError);
    }
    // A complete list with no match still cannot prove the POST was rejected:
    // exchange visibility may lag the write. Leave the intent unresolved.
    throw new AmbiguousOrderSubmissionError([identified.client_order_id!], error);
  }
}

export async function cancelOrderV2(orderId: string): Promise<KalshiApiResponse> {
  return callKalshiApi('DELETE', `/portfolio/events/orders/${encodeURIComponent(orderId)}`);
}

export async function batchCancelOrdersV2(orderIds: string[]): Promise<KalshiApiResponse> {
  return callKalshiApi('DELETE', '/portfolio/events/orders/batched', {
    body: { orders: orderIds.map((order_id) => ({ order_id })) },
  });
}

export async function batchCreateOrdersV2(orders: V2OrderBody[]): Promise<KalshiApiResponse> {
  enforceMandate(orders);
  const identified = orders.map(withClientId);
  const ids = identified.map((order) => order.client_order_id!);
  if (new Set(ids).size !== ids.length) throw new Error('Batch orders require distinct client order IDs');
  try {
    const response = await callKalshiApi('POST', '/portfolio/events/orders/batched', {
      body: { orders: identified as unknown as Record<string, unknown>[] },
    });
    // The batch endpoint can return 201 even when individual entries fail.
    // A failed entry may have committed despite a timeout/unavailable error.
    if (!Array.isArray(response.orders) || response.orders.length !== identified.length) {
      throw new AmbiguousOrderSubmissionError(ids, new Error('Batch response was incomplete'));
    }
    const unresolved = response.orders.flatMap((entry, index) =>
      typeof entry === 'object' && entry !== null && typeof (entry as KalshiApiResponse).order_id === 'string'
        ? [] : [identified[index]!]
    );
    if (unresolved.length === 0) return response;
    const found = await findOrdersByClientIds(unresolved);
    if (found.size !== unresolved.length) {
      throw new AmbiguousOrderSubmissionError(unresolved.map((order) => order.client_order_id!),
        new Error('One or more batch entries are unresolved'));
    }
    return {
      ...response,
      orders: response.orders.map((entry, index) => {
        const recovered = found.get(identified[index]!.client_order_id!);
        return recovered ? recoveredCreateResponse(recovered) : entry;
      }),
    };
  } catch (error) {
    if (error instanceof AmbiguousOrderSubmissionError) throw error;
    if (!isUncertainSubmission(error)) throw error;
    try {
      const found = await findOrdersByClientIds(identified);
      if (found.size === identified.length) return { orders: ids.map((id) => recoveredCreateResponse(found.get(id)!)) };
    } catch (lookupError) {
      throw new AmbiguousOrderSubmissionError(ids, lookupError);
    }
    // A batch can partially commit. Never resubmit the whole batch on a
    // missing member, since doing so could duplicate the members already seen.
    throw new AmbiguousOrderSubmissionError(ids, error);
  }
}

export interface V2AmendIntent {
  orderId: string;
  ticker: string;
  action: 'buy' | 'sell';
  side: 'yes' | 'no';
  /** Updated total fillable count (not a delta). */
  count: number;
  priceCents: number;
}

export async function amendOrderV2(intent: V2AmendIntent): Promise<KalshiApiResponse> {
  const side = toV2Side(intent.action, intent.side);
  const count = toV2Count(intent.count);
  const price = toV2Price(intent.priceCents, intent.side);
  enforceMandate([{
    ticker: intent.ticker, side, count, price,
    time_in_force: 'good_till_canceled', self_trade_prevention_type: 'taker_at_cross',
  }]);
  try {
    return await callKalshiApi('POST', `/portfolio/events/orders/${encodeURIComponent(intent.orderId)}/amend`, {
      body: { ticker: intent.ticker, side, count, price },
    });
  } catch (error) {
    if (!isUncertainSubmission(error)) throw error;
    // Read the exchange state for incident analysis. Matching fields alone
    // cannot establish whether this amendment or an earlier one wrote them.
    try {
      await callKalshiApi('GET', `/portfolio/orders/${encodeURIComponent(intent.orderId)}`);
    } catch (lookupError) {
      throw new AmbiguousOrderSubmissionError([intent.orderId], lookupError);
    }
    throw new AmbiguousOrderSubmissionError([intent.orderId], error);
  }
}
