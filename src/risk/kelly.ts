import { callKalshiApi, fetchAllPages, supportsFractional } from "../tools/kalshi/api.js";
import type {
  KalshiBalance,
  KalshiMarket,
  KalshiPosition,
} from "../tools/kalshi/types.js";
import { getBotSetting } from "../utils/bot-config.js";
import { netPosition } from "../tools/kalshi/positions.js";
import { estimateFeePerContract } from "./fees.js";

export interface KellySizeParams {
  edge: number; // octagon_prob - market_prob (signed)
  marketProb: number; // current Kalshi market probability
  multiplier?: number; // Kelly fraction, default 0.5 (half-Kelly)
  maxPositionPct?: number; // max % of bankroll per position, default 0.10
  minEdgeThreshold?: number; // min edge net of fees to size, default 0.05 (5%)
  feeRate?: number; // Kalshi fee coefficient; default risk.fee_rate (taker) or risk.maker_fee_rate (maker)
  execution?: ExecutionMode; // default execution.mode
  market?: KalshiMarket; // for liquidity adjustment (spread, volume)
}

/**
 * maker: post a post-only limit order at the bid (one cent better when the
 * spread allows) and wait to be filled. taker: buy at the ask.
 */
export type ExecutionMode = 'maker' | 'taker';

export interface KellyResult {
  side: 'yes' | 'no'; // which side to buy
  execution?: ExecutionMode; // how entryPriceCents was chosen
  fraction: number; // raw Kelly fraction (before multiplier)
  adjustedFraction: number; // after multiplier + liquidity adj
  contracts: number; // rounded to supported increment
  dollarAmountCents: number; // contracts * entry price in cents
  entryPriceCents: number; // entry price used: ask (taker) or maker limit price
  availableBankroll: number; // cash - open exposure (cents)
  openExposure: number; // sum of market_exposure from positions (cents)
  cashBalance: number; // cents
  portfolioValue: number; // cents
  liquidityAdjusted: boolean;
  netEdge?: number; // edge on the chosen side after the entry price and estimated fee
  feePerContractCents?: number; // estimated fee per contract, before per-order round-up
  skippedReason?: string; // if contracts=0, explains why
}

export interface LiveBankroll {
  cashBalance: number; // cents
  portfolioValue: number; // cents
  openExposure: number; // cents
  availableBankroll: number; // cents
  /** Markets with a non-zero net position on the venue, however they were opened. */
  openPositions: number;
}

/**
 * Fetch live bankroll from Kalshi API.
 * Returns balances and open exposure in cents.
 */
export async function fetchLiveBankroll(): Promise<LiveBankroll> {
  const balanceRes = await callKalshiApi("GET", "/portfolio/balance");
  const balance = balanceRes as unknown as KalshiBalance;

  // Paginated: /portfolio/positions takes cursor + limit (max 1000) and returns
  // a cursor for the next page. A single un-cursored call understates
  // openExposure for any account past the first page — and that number feeds
  // Kelly sizing and the risk gate, so positions would be sized against a
  // bankroll that looks freer than it is. fetchAllPages warns if it hits the
  // page cap with more pages outstanding.
  const positions = await fetchAllPages<KalshiPosition>(
    "/portfolio/positions",
    { limit: 1000 },
    "market_positions",
    20,
  );

  const cashBalance = balance.balance;
  const portfolioValue = balance.portfolio_value;
  const openExposure = positions.reduce((sum, p) => {
    if (p.market_exposure_dollars != null) {
      const parsed = parseFloat(String(p.market_exposure_dollars).trim());
      if (Number.isFinite(parsed)) {
        return sum + Math.round(parsed * 100);
      }
    }
    return sum + (p.market_exposure ?? 0);
  }, 0);
  const availableBankroll = Math.max(0, cashBalance - openExposure);
  const openPositions = positions.filter((p) => netPosition(p) !== 0).length;

  return { cashBalance, portfolioValue, openExposure, availableBankroll, openPositions };
}

/** Parse a dollar-string or integer-cent price field to a decimal (0-1). */
function parsePriceField(dollarStr: string | undefined, legacyDollarStr: string | undefined, centVal: number | undefined): number {
  const d = dollarStr != null ? parseFloat(dollarStr) : legacyDollarStr != null ? parseFloat(legacyDollarStr) : NaN;
  if (Number.isFinite(d)) return d;
  if (centVal != null && Number.isFinite(centVal)) return centVal / 100;
  return NaN;
}

/**
 * Price for a post-only buy on one side of the book: one cent above the best
 * bid when that still sits below the ask, otherwise join the bid. Returns null
 * when there is no bid to join, or when either quote is not on a whole cent
 * (subpenny markets), where cent rounding could land on or through the ask.
 * Inputs and output are dollars (0-1).
 */
export function makerEntryPrice(bid: number, ask: number): number | null {
  if (!Number.isFinite(bid)) return null;
  const onWholeCent = (v: number) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;
  if (!onWholeCent(bid) || (Number.isFinite(ask) && !onWholeCent(ask))) return null;
  const bidCents = Math.round(bid * 100);
  if (bidCents < 1 || bidCents > 98) return null;
  let cents = bidCents + 1;
  if (Number.isFinite(ask)) {
    const askCents = Math.round(ask * 100);
    if (askCents > 0 && cents >= askCents) cents = bidCents;
  }
  return cents / 100;
}

/** Get 24h volume from a market, handling both volume_24h_fp (string) and legacy volume_24h (number). */
export function getVolume24h(market: KalshiMarket): number {
  if (market.volume_24h_fp != null) {
    const v = parseFloat(market.volume_24h_fp);
    if (Number.isFinite(v)) return v;
  }
  if (market.volume_24h != null && Number.isFinite(market.volume_24h)) return market.volume_24h;
  return 0;
}

/** Get the bid/ask spread in cents from a market, handling dollar-string fields. */
export function getSpreadCents(market: KalshiMarket): number {
  const bid = parsePriceField(market.yes_bid_dollars, market.dollar_yes_bid, market.yes_bid);
  const ask = parsePriceField(market.yes_ask_dollars, market.dollar_yes_ask, market.yes_ask);
  if (Number.isFinite(bid) && Number.isFinite(ask)) return Math.round((ask - bid) * 100);
  return 99; // unknown spread → treat as very wide
}

/**
 * Compute Kelly-optimal position size using live Kalshi portfolio data.
 * All amounts in cents (Kalshi's native unit).
 *
 * Let c be the all-in cost of one contract on the chosen side: entry price
 * plus the estimated Kalshi fee. With q the model's probability for that
 * side, the edge is q - c and the Kelly fraction is (q - c) / (1 - c).
 */
export async function kellySize(params: KellySizeParams): Promise<KellyResult> {
  const { edge, marketProb, market } = params;
  const multiplier = params.multiplier ?? (getBotSetting('risk.kelly_multiplier') as number);
  const maxPositionPct = params.maxPositionPct ?? (getBotSetting('risk.max_position_pct') as number);
  const minEdgeThreshold = params.minEdgeThreshold ?? (getBotSetting('risk.min_edge_threshold') as number);
  const execution: ExecutionMode = params.execution
    ?? ((getBotSetting('execution.mode') as string) === 'maker' ? 'maker' : 'taker');
  const feeRate = params.feeRate
    ?? (getBotSetting(execution === 'maker' ? 'risk.maker_fee_rate' : 'risk.fee_rate') as number);

  const bankroll = await fetchLiveBankroll();
  const { cashBalance, portfolioValue, openExposure, availableBankroll } =
    bankroll;

  const side: 'yes' | 'no' = edge >= 0 ? 'yes' : 'no';

  // Compute executable probability from the price we'd actually trade at,
  // expressed as a YES-equivalent (NO price p → 1 - p).
  // taker: YES buy → yes_ask; NO buy → no_ask
  // maker: post-only limit at or just above the bid on the side we buy
  let executableProb: number | null = null;
  if (market && execution === 'maker') {
    if (side === 'yes') {
      const price = makerEntryPrice(
        parsePriceField(market.yes_bid_dollars, market.dollar_yes_bid, market.yes_bid),
        parsePriceField(market.yes_ask_dollars, market.dollar_yes_ask, market.yes_ask),
      );
      if (price != null) executableProb = price;
    } else {
      const price = makerEntryPrice(
        parsePriceField(market.no_bid_dollars, market.dollar_no_bid, market.no_bid),
        parsePriceField(market.no_ask_dollars, market.dollar_no_ask, market.no_ask),
      );
      if (price != null) executableProb = 1 - price;
    }
  } else if (market) {
    if (side === 'yes') {
      const ask = parsePriceField(market.yes_ask_dollars, market.dollar_yes_ask, market.yes_ask);
      if (Number.isFinite(ask) && ask > 0) executableProb = ask;
    } else {
      const noAsk = parsePriceField(market.no_ask_dollars, market.dollar_no_ask, market.no_ask);
      if (Number.isFinite(noAsk) && noAsk > 0) executableProb = 1 - noAsk;
    }
  }
  // Fall back to midpoint if no executable quote is available
  const pricingProb = executableProb ?? marketProb;

  // Recompute edge relative to executable quote to avoid overstating edge;
  // when no executable quote is available, use the original edge directly
  // to avoid floating-point roundtrip error from (marketProb + edge) - marketProb.
  const executableEdge = executableProb != null
    ? (marketProb + edge) - executableProb
    : edge;
  // Edge on the side we'd buy (positive = favourable), then net of the fee.
  // The fee depends only on p(1-p), so it's the same whether p is the YES
  // price or the NO price.
  const sideEdge = side === 'yes' ? executableEdge : -executableEdge;
  const feePerContract = estimateFeePerContract(pricingProb, feeRate);
  const netEdge = sideEdge - feePerContract;
  const feePerContractCents = feePerContract * 100;

  // Entry price from executable quote — computed early so it's available even when sizing is skipped
  let entryPriceCents: number;
  if (side === 'yes') {
    entryPriceCents = executableProb != null ? Math.round(executableProb * 100) : Math.round(marketProb * 100);
  } else {
    entryPriceCents = executableProb != null ? Math.round((1 - executableProb) * 100) : Math.round((1 - marketProb) * 100);
  }

  const makeResult = (overrides: Partial<KellyResult> = {}): KellyResult => ({
    side,
    execution,
    fraction: 0,
    adjustedFraction: 0,
    contracts: 0,
    dollarAmountCents: 0,
    entryPriceCents,
    availableBankroll,
    openExposure,
    cashBalance,
    portfolioValue,
    liquidityAdjusted: false,
    netEdge,
    feePerContractCents,
    ...overrides,
  });

  // A maker order needs a bid to sit at; posting at the last trade price
  // could cross the book and be rejected as post-only.
  if (execution === 'maker' && executableProb == null) {
    return makeResult({ skippedReason: market
      ? `No whole-cent ${side.toUpperCase()} bid to place a maker order at`
      : 'No order book quote to place a maker order at' });
  }

  // Minimum edge threshold, net of fees — don't size if edge is within model error
  if (!(netEdge > 0) || netEdge < minEdgeThreshold) {
    return makeResult({ skippedReason: `Edge ${(netEdge * 100).toFixed(1)}% after ${feePerContractCents.toFixed(2)}¢ fee is below ${(minEdgeThreshold * 100).toFixed(0)}% threshold` });
  }

  // Guard against extreme probabilities that would cause division by zero
  if (pricingProb <= 0 || pricingProb >= 1) {
    return makeResult({ skippedReason: 'Extreme probability — cannot size' });
  }

  // Kelly formula for a binary contract with all-in cost c = price + fee:
  // f* = (q - c) / (1 - c) = netEdge / (1 - c)
  // YES: price is pricingProb; NO: price is (1 - pricingProb).
  const sidePrice = side === 'yes' ? pricingProb : 1 - pricingProb;
  const allInCost = sidePrice + feePerContract;
  if (allInCost >= 1) {
    return makeResult({ skippedReason: 'Price plus fee leaves no payoff — cannot size' });
  }
  const fraction = netEdge / (1 - allInCost);

  let adjustedFraction = fraction * multiplier;
  let liquidityAdjusted = false;

  // Liquidity adjustment: wide spread or low volume → apply haircut
  if (market) {
    const spreadCents = getSpreadCents(market);
    const liqSpreadThreshold = getBotSetting('risk.liquidity_spread_threshold') as number;
    const liqVolumeThreshold = getBotSetting('risk.liquidity_volume_threshold') as number;
    const liqHaircut = getBotSetting('risk.liquidity_haircut') as number;
    if (spreadCents > liqSpreadThreshold || getVolume24h(market) < liqVolumeThreshold) {
      adjustedFraction *= liqHaircut;
      liquidityAdjusted = true;
    }
  }

  // Dollar amount before position cap
  let dollarAmountCents = Math.floor(adjustedFraction * availableBankroll);

  // Cap at maxPositionPct of available bankroll
  const maxDollar = Math.floor(maxPositionPct * availableBankroll);
  dollarAmountCents = Math.min(dollarAmountCents, maxDollar);

  // Size against the all-in cost per contract so the fee comes out of the
  // budget rather than on top of it.
  const costPerContractCents = entryPriceCents + feePerContractCents;
  let contracts = 0;
  if (entryPriceCents > 0 && dollarAmountCents > 0) {
    if (market && supportsFractional(market) && market.tick_size > 0) {
      const rawContracts = dollarAmountCents / costPerContractCents;
      contracts =
        Math.floor(rawContracts / market.tick_size) * market.tick_size;
    } else {
      contracts = Math.floor(dollarAmountCents / costPerContractCents);
    }
  }

  const skippedReason = contracts === 0
    ? (availableBankroll === 0
      ? 'No available bankroll'
      : entryPriceCents === 0
        ? 'Entry price rounds to zero'
        : 'Position too small for bankroll size')
    : undefined;

  // Recalculate dollar amount based on actual contracts (contract cost only;
  // the estimated fee is reported separately in feePerContractCents)
  dollarAmountCents = contracts * entryPriceCents;

  return makeResult({
    fraction,
    adjustedFraction,
    contracts,
    dollarAmountCents,
    entryPriceCents,
    liquidityAdjusted,
    skippedReason,
  });
}
