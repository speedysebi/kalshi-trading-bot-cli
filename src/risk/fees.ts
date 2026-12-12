/**
 * Kalshi trading-fee estimate.
 *
 * Kalshi charges ceil(rate × C × P × (1 − P)) dollars per order, where P is
 * the contract price in dollars and C the contract count. The general taker
 * rate is 0.07; some series use other rates and makers often pay less or
 * nothing (https://kalshi.com/fee-schedule). Verify the rate for the series
 * you trade and set `risk.fee_rate` accordingly.
 *
 * This returns the per-contract fee *before* the per-order round-up to a
 * whole cent, so it slightly understates the fee on small orders.
 */
export function estimateFeePerContract(priceDollars: number, feeRate: number): number {
  if (!Number.isFinite(priceDollars) || !Number.isFinite(feeRate)) return 0;
  if (priceDollars <= 0 || priceDollars >= 1 || feeRate <= 0) return 0;
  return feeRate * priceDollars * (1 - priceDollars);
}
