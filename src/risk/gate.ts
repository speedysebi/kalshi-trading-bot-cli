import type { Database } from 'bun:sqlite';
import { isTradableMarketStatus, type KalshiMarket } from '../tools/kalshi/types.js';
import type { KellyResult } from './kelly.js';
import { getSpreadCents, getVolume24h } from './kelly.js';
import { isCorrelated } from './correlation.js';
import { getOpenPositions } from '../db/positions.js';
import { getLatestSnapshot } from '../db/risk.js';
import { getBotSetting } from '../utils/bot-config.js';

export interface RiskConfig {
  maxSpreadCents?: number;     // default 5
  minVolume24h?: number;       // default 500
  maxPerCategory?: number;     // default 3
  maxTotalPositions?: number;  // default 10
  maxDrawdownPct?: number;     // default 0.20
  maxPositionPct?: number;     // default 0.10
  maxSnapshotAgeSeconds?: number; // default 300
  minEntryPriceCents?: number; // default risk.min_entry_price_cents (15); 0 disables
}

export interface RiskGateParams {
  ticker: string;
  eventTicker: string;
  kelly: KellyResult;
  market: KalshiMarket;
  db: Database;
  config?: RiskConfig;
}

export interface RiskCheck {
  name: string;
  passed: boolean;
  reason: string;
}

export interface RiskGateResult {
  passed: boolean;
  checks: RiskCheck[];
}

/**
 * Pre-execution risk gate. All checks must pass.
 */
export function riskGate(params: RiskGateParams): RiskGateResult {
  const { ticker, eventTicker, kelly, market, db, config } = params;

  const maxSpreadCents = config?.maxSpreadCents ?? (getBotSetting('risk.max_spread_cents') as number);
  const minVolume24h = config?.minVolume24h ?? (getBotSetting('risk.min_volume_24h') as number);
  const maxPerCategory = config?.maxPerCategory ?? (getBotSetting('risk.max_per_category') as number);
  const maxTotalPositions = config?.maxTotalPositions ?? (getBotSetting('risk.max_positions') as number);
  const maxDrawdownPct = config?.maxDrawdownPct ?? (getBotSetting('risk.max_drawdown') as number);
  const maxPositionPct = config?.maxPositionPct ?? (getBotSetting('risk.max_position_pct') as number);
  const maxSnapshotAgeSeconds = config?.maxSnapshotAgeSeconds ?? 300;
  const minEntryPriceCents = config?.minEntryPriceCents ?? (getBotSetting('risk.min_entry_price_cents') as number);

  const checks: RiskCheck[] = [];
  const limitsValid = [maxSpreadCents, minVolume24h, maxPerCategory, maxTotalPositions,
    maxDrawdownPct, maxPositionPct, maxSnapshotAgeSeconds, minEntryPriceCents].every((value) => Number.isFinite(value))
    && maxSpreadCents >= 0 && minVolume24h >= 0
    && Number.isInteger(maxPerCategory) && maxPerCategory > 0
    && Number.isInteger(maxTotalPositions) && maxTotalPositions > 0
    && maxDrawdownPct > 0 && maxDrawdownPct <= 1
    && maxPositionPct > 0 && maxPositionPct <= 1
    && maxSnapshotAgeSeconds > 0
    && minEntryPriceCents >= 0 && minEntryPriceCents < 100;
  checks.push({
    name: 'configuration',
    passed: limitsValid,
    reason: limitsValid ? 'Risk limits are valid' : 'Risk limits are missing or invalid',
  });

  // 1. Kelly check — contracts > 0 and dollar amount within position limit
  // Re-check against maxPositionPct independently (kelly.ts uses its own default which may differ)
  const kellyMaxDollar = Math.floor(kelly.availableBankroll * maxPositionPct);
  const kellyKnown = [kelly.contracts, kelly.dollarAmountCents, kelly.availableBankroll,
    kelly.cashBalance, kelly.portfolioValue, kelly.openExposure, kelly.entryPriceCents].every(
    (value) => Number.isFinite(value) && value >= 0,
  ) && kelly.availableBankroll > 0 && kelly.dollarAmountCents > 0
    && kelly.entryPriceCents > 0 && kelly.entryPriceCents < 100;
  const kellyWithinLimit = kellyKnown && kelly.dollarAmountCents <= kellyMaxDollar;
  const kellyPassed = kellyKnown && kelly.contracts > 0 && kellyWithinLimit;
  checks.push({
    name: 'kelly',
    passed: kellyPassed,
    reason: !kellyKnown
      ? 'Bankroll or sizing is unavailable'
      : kelly.contracts === 0
      ? (kelly.skippedReason
        ? `Kelly produced 0 contracts: ${kelly.skippedReason}`
        : `Kelly produced 0 contracts for ${ticker}`)
      : !kellyWithinLimit
        ? `Dollar amount $${(kelly.dollarAmountCents / 100).toFixed(2)} exceeds ${maxPositionPct * 100}% of bankroll $${(kelly.availableBankroll / 100).toFixed(2)}`
        : `${kelly.contracts} ${kelly.side.toUpperCase()} contracts, $${(kelly.dollarAmountCents / 100).toFixed(2)} within limits`,
  });

  // 2. Liquidity check — spread and volume (using dollar-aware spread)
  const spreadCents = getSpreadCents(market);
  const spreadOk = Number.isFinite(spreadCents) && spreadCents >= 0 && spreadCents < maxSpreadCents;
  const vol24h = getVolume24h(market);
  const volumeOk = Number.isFinite(vol24h) && vol24h >= 0 && vol24h >= minVolume24h;
  const liquidityPassed = spreadOk && volumeOk;
  checks.push({
    name: 'liquidity',
    passed: liquidityPassed,
    reason: !spreadOk
      ? `Spread ${spreadCents}¢ >= max ${maxSpreadCents}¢`
      : !volumeOk
        ? `24h volume ${vol24h} < min ${minVolume24h}`
        : `Spread ${spreadCents}¢, volume ${vol24h} OK`,
  });

  // 2b. Price band — don't buy longshots. Studies of Kalshi trade data find
  // low-priced contracts win less often than their price implies, and the fee
  // is the largest share of the stake there. Applies to whichever side
  // (YES or NO) we'd buy.
  // With no sized trade there is nothing to price; the kelly check above
  // already fails the gate, so don't add a second, misleading failure.
  const noTrade = !(kelly.contracts > 0);
  const entryKnown = Number.isFinite(kelly.entryPriceCents) && kelly.entryPriceCents > 0;
  const priceBandPassed = noTrade || (entryKnown && kelly.entryPriceCents >= minEntryPriceCents);
  checks.push({
    name: 'price_band',
    passed: priceBandPassed,
    reason: noTrade
      ? 'n/a (no sized trade)'
      : !entryKnown
      ? 'Entry price is unavailable'
      : priceBandPassed
        ? `Entry ${kelly.entryPriceCents}¢ >= min ${minEntryPriceCents}¢`
        : `Entry ${kelly.entryPriceCents}¢ ${kelly.side.toUpperCase()} is below min ${minEntryPriceCents}¢ (longshot)`,
  });

  checks.push({
    name: 'market_status',
    passed: isTradableMarketStatus(market.status),
    reason: isTradableMarketStatus(market.status) ? 'Market is open' : `Market status is ${market.status || 'unknown'}`,
  });

  // 3. Correlation check — category concentration
  let correlated = true;
  let correlationAvailable = false;
  try {
    correlated = isCorrelated(eventTicker, db, maxPerCategory);
    correlationAvailable = true;
  } catch { /* Unavailable local state cannot authorize an order. */ }
  checks.push({
    name: 'correlation',
    passed: correlationAvailable && !correlated,
    reason: !correlationAvailable
      ? 'Position correlation state is unavailable'
      : correlated
      ? `Category for ${eventTicker} already has ${maxPerCategory}+ open positions`
      : `Category concentration within limit`,
  });

  // 4. Concentration check — total open positions
  let openPositionsCount: number | null = null;
  try { openPositionsCount = getOpenPositions(db).length; } catch { /* Fail closed. */ }
  const concentrationPassed = openPositionsCount !== null && openPositionsCount < maxTotalPositions;
  checks.push({
    name: 'concentration',
    passed: concentrationPassed,
    reason: openPositionsCount === null
      ? 'Position state is unavailable'
      : concentrationPassed
        ? `${openPositionsCount} open positions < max ${maxTotalPositions}`
        : `${openPositionsCount} open positions >= max ${maxTotalPositions}`,
  });

  // 5. Drawdown check — current drawdown vs limit
  let snapshot: ReturnType<typeof getLatestSnapshot> = null;
  try { snapshot = getLatestSnapshot(db); } catch { /* Fail closed. */ }
  const now = Math.floor(Date.now() / 1000);
  const snapshotFresh = !!snapshot && Number.isFinite(snapshot.timestamp)
    && snapshot.timestamp <= now && now - snapshot.timestamp <= maxSnapshotAgeSeconds;
  const drawdownKnown = snapshotFresh && snapshot?.drawdown_current != null
    && Number.isFinite(snapshot.drawdown_current) && snapshot.drawdown_current >= 0;
  const drawdown = snapshot?.drawdown_current;
  const drawdownPassed = drawdownKnown && drawdown != null && drawdown < maxDrawdownPct;
  checks.push({
    name: 'drawdown',
    passed: drawdownPassed,
    reason: !drawdownKnown
      ? 'Drawdown snapshot is missing, stale, or invalid'
      : drawdown != null && drawdown < maxDrawdownPct
        ? `Drawdown ${(drawdown * 100).toFixed(1)}% < max ${maxDrawdownPct * 100}%`
        : `Drawdown ${((drawdown ?? 0) * 100).toFixed(1)}% >= max ${maxDrawdownPct * 100}%`,
  });

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
}
