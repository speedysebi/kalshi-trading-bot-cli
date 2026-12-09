/**
 * Paper-trading ledger: record candidates and assume immediate execution
 * against displayed top-of-book liquidity, with no queue or latency model.
 * Settled P&L subtracts a generic estimated taker fee; series-specific fees
 * may differ. Every hypothetical fill auto-files a hypothesis.
 */
import type { Database } from 'bun:sqlite';
import { callKalshiApi, KalshiApiError } from '../tools/kalshi/api.js';
import { isTradableMarketStatus } from '../tools/kalshi/types.js';
import { getLatestEdge } from '../db/edge.js';
import { addHypothesis } from '../db/hypotheses.js';

export interface PaperPosition {
  id: number;
  ticker: string;
  event_ticker: string;
  action: 'buy' | 'sell';
  side: 'yes' | 'no';
  count: number;
  entry_price: number;
  model_prob: number | null;
  market_prob: number | null;
  edge: number | null;
  status: 'open' | 'settled' | 'closed';
  outcome: string | null;
  realized_pnl: number | null;
  estimated_fee: number;
  opened_at: number;
  settled_at: number | null;
}

/** The settlement side that profits: buy yes / sell no ⇒ yes, else no. */
export function winningSide(action: 'buy' | 'sell', side: 'yes' | 'no'): 'yes' | 'no' {
  return (action === 'buy') === (side === 'yes') ? 'yes' : 'no';
}

/** Dollars at risk: a buyer stakes the price, a seller stakes the complement. */
export function capitalAtRisk(p: { action: 'buy' | 'sell'; count: number; entry_price: number }): number {
  const perContract = p.action === 'buy' ? p.entry_price : 100 - p.entry_price;
  return (perContract / 100) * p.count;
}

/**
 * Flat-bet P&L in dollars. entry_price is quoted on the position's own side.
 * Buyer at p: win +(100-p), lose -p. Seller at p keeps the premium on a win
 * (+p) and pays out the complement on a loss (-(100-p)) — short economics
 * are the mirror of the long side, not the same formula.
 */
export function settlePnl(p: { action: 'buy' | 'sell'; side: 'yes' | 'no'; count: number; entry_price: number }, result: 'yes' | 'no'): number {
  const won = winningSide(p.action, p.side) === result;
  const winPerContract = p.action === 'buy' ? 100 - p.entry_price : p.entry_price;
  const lossPerContract = p.action === 'buy' ? p.entry_price : 100 - p.entry_price;
  return won ? (winPerContract / 100) * p.count : -(lossPerContract / 100) * p.count;
}

export function openPaperPosition(
  db: Database,
  o: { ticker: string; action: 'buy' | 'sell'; side: 'yes' | 'no'; count: number; priceCents: number; eventTicker?: string; estimatedFee?: number },
): number {
  const edge = getLatestEdge(db, o.ticker);
  const result = db
    .prepare(
      `INSERT INTO paper_positions (ticker, event_ticker, action, side, count, entry_price, model_prob, market_prob, edge, estimated_fee, opened_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      o.ticker,
      o.eventTicker ?? '',
      o.action,
      o.side,
      o.count,
      o.priceCents,
      edge && !edge.cache_miss ? edge.model_prob : null,
      edge && !edge.cache_miss ? edge.market_prob : null,
      edge && !edge.cache_miss ? edge.edge : null,
      o.estimatedFee ?? 0,
      Math.floor(Date.now() / 1000),
    );
  const id = Number(result.lastInsertRowid);
  try {
    const predicted = winningSide(o.action, o.side);
    addHypothesis(db, {
      claim: `PAPER ${o.action.toUpperCase()} ${o.side.toUpperCase()} x${o.count} on ${o.ticker} at ${o.priceCents}¢ settles ${predicted.toUpperCase()}`,
      ticker: o.ticker,
      predictedSide: predicted,
      source: 'paper',
    });
  } catch { /* registry is additive */ }
  return id;
}

export interface PaperDecisionInput {
  ticker: string;
  action: 'buy' | 'sell';
  side: 'yes' | 'no';
  count: number;
  limitPrice?: number;
}

export interface PaperDecisionResult {
  status: 'filled' | 'partial' | 'no_fill' | 'rejected';
  reason?: string;
  positionId?: number;
  filledCount: number;
  displayedPrice?: number;
  displayedSize?: number;
  estimatedFee?: number;
}

type PaperSnapshot = { market?: Record<string, unknown>; orderbook?: Record<string, unknown> };
export type PaperSnapshotFetcher = (ticker: string) => Promise<PaperSnapshot>;

async function fetchPaperSnapshot(ticker: string): Promise<PaperSnapshot> {
  const marketResponse = await callKalshiApi('GET', `/markets/${ticker}`) as Record<string, unknown>;
  const bookResponse = await callKalshiApi('GET', `/markets/${ticker}/orderbook`) as Record<string, unknown>;
  return {
    market: (marketResponse.market ?? marketResponse) as Record<string, unknown>,
    orderbook: (bookResponse.orderbook_fp ?? bookResponse.orderbook ?? bookResponse) as Record<string, unknown>,
  };
}

function bookLevels(raw: unknown, dollarPrices: boolean): Array<{ price: number; size: number }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown) => {
    if (!Array.isArray(entry) || entry.length < 2) return [];
    const price = Number(entry[0]) * (dollarPrices ? 100 : 1);
    const size = Number(entry[1]);
    return Number.isFinite(price) && price > 0 && price < 100 && Number.isFinite(size) && size > 0
      ? [{ price, size }]
      : [];
  });
}

function quoteTimestamp(orderbook: Record<string, unknown> | undefined): number | undefined {
  // Market updated_time is not a book timestamp. REST books currently omit one.
  const raw = orderbook?.timestamp ?? orderbook?.updated_time;
  if (typeof raw !== 'string') return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

/** Record every valid candidate, including missing books and rejected limits. A fill consumes displayed top-level size only. */
export async function recordPaperDecision(
  db: Database,
  input: PaperDecisionInput,
  fetchSnapshot: PaperSnapshotFetcher = fetchPaperSnapshot,
): Promise<PaperDecisionResult> {
  if (!Number.isSafeInteger(input.count) || input.count <= 0) {
    throw new RangeError('Paper count must be a positive safe integer');
  }
  if (input.limitPrice !== undefined &&
      (!Number.isInteger(input.limitPrice) || input.limitPrice < 1 || input.limitPrice > 99)) {
    throw new RangeError('Paper limit price must be an integer from 1 to 99 cents');
  }
  const observedAt = Math.floor(Date.now() / 1000);
  let quoteReceivedAt = observedAt;
  let status: PaperDecisionResult['status'] = 'rejected';
  let reason: string | undefined;
  let displayedPrice: number | undefined;
  let displayedSize: number | undefined;
  let filledCount = 0;
  let positionId: number | undefined;
  let estimatedFee: number | undefined;
  let quoteAt: number | undefined;

  try {
    const { market, orderbook } = await fetchSnapshot(input.ticker);
    quoteReceivedAt = Math.floor(Date.now() / 1000);
    quoteAt = quoteTimestamp(orderbook);
    if (!isTradableMarketStatus(market?.status)) {
      reason = `Market status is ${String(market?.status ?? 'unknown')}`;
    } else {
      // Kalshi books list bids on each side; buying crosses the opposite bid at its complement.
      const bidSide = input.action === 'buy' ? (input.side === 'yes' ? 'no' : 'yes') : input.side;
      const fixedPoint = orderbook?.[`${bidSide}_dollars`];
      const levels = bookLevels(fixedPoint ?? orderbook?.[bidSide], fixedPoint !== undefined)
        .sort((a, b) => b.price - a.price);
      const top = levels[0];
      if (!top) {
        status = 'no_fill';
        reason = 'No displayed orderbook depth';
      } else {
        displayedPrice = input.action === 'buy' ? 100 - top.price : top.price;
        displayedSize = top.size;
        if (input.limitPrice !== undefined &&
            (input.action === 'buy' ? displayedPrice > input.limitPrice : displayedPrice < input.limitPrice)) {
          status = 'no_fill';
          reason = 'Displayed price does not meet limit';
        } else {
          filledCount = Math.min(input.count, top.size);
          status = filledCount < input.count ? 'partial' : 'filled';
          // Generic taker estimate; series-specific exchange fees require a separate fee schedule.
          const p = displayedPrice / 100;
          estimatedFee = Math.ceil(0.07 * p * (1 - p) * filledCount * 100) / 100;
        }
      }
    }
  } catch (err) {
    reason = `Quote unavailable: ${err instanceof Error ? err.message : String(err)}`;
  }

  // Keep the hypothetical position and its decision in the same SQLite transaction.
  // A write failure must surface to the caller rather than become a quote rejection.
  db.transaction(() => {
    if (filledCount > 0 && displayedPrice !== undefined) {
      positionId = openPaperPosition(db, {
        ticker: input.ticker, action: input.action, side: input.side,
        count: filledCount, priceCents: displayedPrice, estimatedFee,
      });
    }
    db.prepare(`INSERT INTO paper_decisions
    (ticker, action, side, requested_count, limit_price, observed_at, quote_at, quote_age_seconds,
     displayed_price, displayed_size, filled_count, fill_rule, estimated_fee, status, reject_reason, paper_position_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      input.ticker, input.action, input.side, input.count, input.limitPrice ?? null,
      observedAt, quoteAt ?? null, quoteAt === undefined ? null : Math.max(0, quoteReceivedAt - quoteAt),
      displayedPrice ?? null, displayedSize ?? null, filledCount,
      quoteAt === undefined
        ? 'immediate top-of-book, no queue or latency; quote freshness unverified'
        : 'immediate top-of-book, no queue or latency',
      estimatedFee ?? null, status, reason ?? null, positionId ?? null,
    );
  })();
  return { status, reason, positionId, filledCount, displayedPrice, displayedSize, estimatedFee };
}

/** Fetch a market's settlement result; 'yes' | 'no' | null when unresolved. */
export type MarketResultFetcher = (ticker: string) => Promise<'yes' | 'no' | null>;

async function fetchMarketResult(ticker: string): Promise<'yes' | 'no' | null> {
  try {
    const res = (await callKalshiApi('GET', `/markets/${ticker}`)) as { market?: { result?: string } };
    const result = (res.market ?? (res as { result?: string })).result?.toLowerCase();
    return result === 'yes' || result === 'no' ? result : null;
  } catch (err) {
    if (err instanceof KalshiApiError && err.statusCode === 404) return null;
    return null; // transient — retry next pass
  }
}

/**
 * Settle open paper positions whose markets have resolved on Kalshi.
 * Returns how many settled this pass. Network failures leave positions open.
 * `fetchResult` is injectable for tests.
 */
export async function settlePaperPositions(db: Database, fetchResult: MarketResultFetcher = fetchMarketResult): Promise<number> {
  const open = db
    .prepare(`SELECT * FROM paper_positions WHERE status = 'open'`)
    .all() as PaperPosition[];
  let settled = 0;
  const byTicker = new Map<string, PaperPosition[]>();
  for (const p of open) {
    const arr = byTicker.get(p.ticker) ?? [];
    arr.push(p);
    byTicker.set(p.ticker, arr);
  }
  for (const [ticker, positions] of byTicker) {
    const result = await fetchResult(ticker);
    if (result === null) continue;
    for (const p of positions) {
      const pnl = settlePnl(p, result) - p.estimated_fee;
      db.prepare(
        `UPDATE paper_positions SET status = 'settled', outcome = ?, realized_pnl = ?, settled_at = ? WHERE id = ? AND status = 'open'`,
      ).run(result, pnl, Math.floor(Date.now() / 1000), p.id);
      settled++;
    }
  }
  return settled;
}

export interface PaperSummary {
  open: number;
  settled: number;
  open_capital: number;
  realized_pnl: number;
  capital_settled: number;
  roi: number;
  wins: number;
  losses: number;
  win_rate: number | null;
  average_settled_pnl: number | null;
  candidates: number;
  no_fill: number;
  rejected: number;
  partial: number;
}

export function paperSummary(db: Database): PaperSummary {
  const agg = db
    .prepare(
      `SELECT
         COALESCE(SUM(status = 'open'), 0) AS open,
         COALESCE(SUM(status = 'settled'), 0) AS settled,
         COALESCE(SUM(CASE WHEN status = 'open' THEN (CASE WHEN action = 'buy' THEN entry_price ELSE 100 - entry_price END) / 100.0 * count END), 0) AS open_capital,
         COALESCE(SUM(CASE WHEN status = 'settled' THEN realized_pnl END), 0) AS realized_pnl,
         COALESCE(SUM(CASE WHEN status = 'settled' THEN (CASE WHEN action = 'buy' THEN entry_price ELSE 100 - entry_price END) / 100.0 * count END), 0) AS capital_settled,
         COALESCE(SUM(status = 'settled' AND realized_pnl > 0), 0) AS wins,
         COALESCE(SUM(status = 'settled' AND realized_pnl < 0), 0) AS losses
       FROM paper_positions`,
    )
    .get() as Omit<PaperSummary, 'roi' | 'win_rate' | 'average_settled_pnl' | 'candidates' | 'no_fill' | 'rejected' | 'partial'>;
  const decisions = db.prepare(`SELECT COUNT(*) AS candidates,
    COALESCE(SUM(status = 'no_fill'), 0) AS no_fill,
    COALESCE(SUM(status = 'rejected'), 0) AS rejected,
    COALESCE(SUM(status = 'partial'), 0) AS partial FROM paper_decisions`).get() as Pick<PaperSummary, 'candidates' | 'no_fill' | 'rejected' | 'partial'>;
  const decided = agg.wins + agg.losses;
  return {
    ...agg,
    ...decisions,
    roi: agg.capital_settled > 0 ? agg.realized_pnl / agg.capital_settled : 0,
    win_rate: decided > 0 ? agg.wins / decided : null,
    average_settled_pnl: agg.settled > 0 ? agg.realized_pnl / agg.settled : null,
  };
}

export function listPaperPositions(db: Database, limit = 20): PaperPosition[] {
  return db
    .prepare(`SELECT * FROM paper_positions ORDER BY (status = 'open') DESC, opened_at DESC LIMIT ?`)
    .all(limit) as PaperPosition[];
}

export function formatPaperHuman(rows: PaperPosition[], summary: PaperSummary, justSettled: number): string {
  const lines: string[] = [];
  lines.push('**Paper Trading Ledger**');
  lines.push('');
  if (justSettled > 0) lines.push(`${justSettled} position${justSettled === 1 ? '' : 's'} settled this pass.`);
  lines.push(
    `${summary.open} open ($${summary.open_capital.toFixed(2)} at risk) · ${summary.settled} settled · ` +
    `realized ${summary.realized_pnl >= 0 ? '+' : ''}$${summary.realized_pnl.toFixed(2)} (${(summary.roi * 100).toFixed(1)}% ROI) · ${summary.wins}W/${summary.losses}L`,
  );
  lines.push(`${summary.candidates} candidates · ${summary.no_fill} no fill · ${summary.rejected} rejected · ${summary.partial} partial`);
  lines.push(
    `Win rate ${summary.win_rate === null ? '--' : `${(summary.win_rate * 100).toFixed(1)}%`} · ` +
    `Avg settled P&L ${summary.average_settled_pnl === null
      ? '--'
      : `${summary.average_settled_pnl >= 0 ? '+' : ''}$${summary.average_settled_pnl.toFixed(2)}`}`,
  );
  if (rows.length === 0) {
    lines.push('');
    lines.push('No paper positions. Open one: /paper buy <ticker> <count> [price] [yes|no]');
    return lines.join('\n');
  }
  lines.push('');
  for (const p of rows) {
    const badge = p.status === 'open' ? '○' : (p.realized_pnl ?? 0) >= 0 ? '✓' : '✗';
    const pnl = p.status === 'settled' ? `  ${p.realized_pnl! >= 0 ? '+' : ''}$${p.realized_pnl!.toFixed(2)} (${p.outcome?.toUpperCase()})` : '';
    const model = p.model_prob !== null ? `  model=${(p.model_prob * 100).toFixed(0)}%` : '';
    lines.push(`  ${badge} #${p.id} ${p.action.toUpperCase()} ${p.side.toUpperCase()} x${p.count} ${p.ticker} @ ${p.entry_price}¢${model}${pnl}`);
  }
  return lines.join('\n');
}
