import { describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { migrate } from '../../db/schema';
import { openPaperPosition, recordPaperDecision, settlePaperPositions, paperSummary, settlePnl, winningSide, listPaperPositions, formatPaperHuman } from '../paper';

function freshDb() {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}

describe('paper P&L math', () => {
  test('winning side follows the quadrant', () => {
    expect(winningSide('buy', 'yes')).toBe('yes');
    expect(winningSide('sell', 'yes')).toBe('no');
    expect(winningSide('buy', 'no')).toBe('no');
    expect(winningSide('sell', 'no')).toBe('yes');
  });

  test('settlePnl pays (100-entry) on wins, -entry on losses', () => {
    const p = { action: 'buy' as const, side: 'yes' as const, count: 10, entry_price: 40 };
    expect(settlePnl(p, 'yes')).toBeCloseTo(6);
    expect(settlePnl(p, 'no')).toBeCloseTo(-4);
  });
});

describe('paper ledger lifecycle', () => {
  test('open → settle → summary, and a hypothesis is auto-filed', async () => {
    const db = freshDb();
    openPaperPosition(db, { ticker: 'KX-T', action: 'buy', side: 'yes', count: 10, priceCents: 40 });
    expect(paperSummary(db).open).toBe(1);
    const hyp = db.prepare(`SELECT claim, predicted_side, source FROM hypotheses WHERE ticker = 'KX-T'`).get() as { claim: string; predicted_side: string; source: string };
    expect(hyp.source).toBe('paper');
    expect(hyp.predicted_side).toBe('yes');

    const settled = await settlePaperPositions(db, async () => 'yes');
    expect(settled).toBe(1);
    const s = paperSummary(db);
    expect(s.settled).toBe(1);
    expect(s.realized_pnl).toBeCloseTo(6);
    expect(s.roi).toBeCloseTo(6 / 4);
    expect(listPaperPositions(db)[0].outcome).toBe('yes');
  });

  test('unresolved markets stay open', async () => {
    const db = freshDb();
    openPaperPosition(db, { ticker: 'KX-T', action: 'buy', side: 'no', count: 1, priceCents: 60 });
    expect(await settlePaperPositions(db, async () => null)).toBe(0);
    expect(paperSummary(db).open).toBe(1);
  });

  test('reports decided win rate and average P&L across settled positions', async () => {
    const db = freshDb();
    openPaperPosition(db, { ticker: 'KX-W', action: 'buy', side: 'yes', count: 10, priceCents: 40 });
    openPaperPosition(db, { ticker: 'KX-L', action: 'buy', side: 'yes', count: 10, priceCents: 40 });
    await settlePaperPositions(db, async (ticker) => ticker === 'KX-W' ? 'yes' : 'no');

    const summary = paperSummary(db);
    expect(summary.win_rate).toBeCloseTo(0.5);
    expect(summary.average_settled_pnl).toBeCloseTo(1);
    expect(formatPaperHuman(listPaperPositions(db), summary, 2)).toContain('Win rate 50.0% · Avg settled P&L +$1.00');
  });

  test('shows no win rate or average before any settlement', () => {
    const db = freshDb();
    const summary = paperSummary(db);
    expect(summary.win_rate).toBeNull();
    expect(summary.average_settled_pnl).toBeNull();
    expect(formatPaperHuman([], summary, 0)).toContain('Win rate -- · Avg settled P&L --');
  });
});

describe('shadow decisions', () => {
  test('rejects malformed counts and limits before fetching or writing', async () => {
    const db = freshDb();
    let fetches = 0;
    const fetchSnapshot = async () => {
      fetches++;
      return { market: { status: 'active' }, orderbook: { no: [[60, 10]] } };
    };
    const valid = { ticker: 'KX-BOOK', action: 'buy' as const, side: 'yes' as const, count: 1 };
    for (const count of [0, -1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(recordPaperDecision(db, { ...valid, count }, fetchSnapshot)).rejects.toThrow(RangeError);
    }
    for (const limitPrice of [0, 100, NaN, 1.5]) {
      await expect(recordPaperDecision(db, { ...valid, limitPrice }, fetchSnapshot)).rejects.toThrow(RangeError);
    }
    expect(fetches).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM paper_decisions').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM paper_positions').get()).toEqual({ n: 0 });
  });

  test('measures quote age at receipt after a delayed fetch', async () => {
    const db = freshDb();
    const start = Date.now();
    let offset = 0;
    const clock = spyOn(Date, 'now').mockImplementation(() => start + offset);
    try {
      await recordPaperDecision(db,
        { ticker: 'KX-BOOK', action: 'buy', side: 'yes', count: 1 },
        async () => {
          offset = 3000;
          return { market: { status: 'active' }, orderbook: { no: [[60, 1]], timestamp: new Date(start - 5000).toISOString() } };
        },
      );
      const row = db.prepare('SELECT observed_at, quote_at, quote_age_seconds FROM paper_decisions').get() as {
        observed_at: number; quote_at: number; quote_age_seconds: number;
      };
      expect(row.quote_age_seconds).toBe(8);
      expect(row.observed_at - row.quote_at).toBe(5);
    } finally {
      clock.mockRestore();
    }
  });

  test('records a partial displayed fill, quote age, fee, and net settlement', async () => {
    const db = freshDb();
    const updated = new Date(Date.now() - 5_000).toISOString();
    const decision = await recordPaperDecision(db,
      { ticker: 'KX-BOOK', action: 'buy', side: 'yes', count: 10, limitPrice: 45 },
      async () => ({ market: { status: 'active' }, orderbook: { no_dollars: [['0.6000', '3.00']], timestamp: updated } }),
    );
    expect(decision.status).toBe('partial');
    expect(decision.filledCount).toBe(3);
    expect(decision.displayedPrice).toBe(40);
    const row = db.prepare('SELECT * FROM paper_decisions').get() as Record<string, number | string>;
    expect(row.quote_age_seconds).toBeGreaterThanOrEqual(5);
    expect(row.displayed_size).toBe(3);
    expect(row.paper_position_id).toBe(decision.positionId!);
    await settlePaperPositions(db, async () => 'yes');
    expect(paperSummary(db).realized_pnl).toBeCloseTo(1.8 - decision.estimatedFee!);
  });

  test('logs unfillable limits and missing depth without inventing positions', async () => {
    const db = freshDb();
    const input = { ticker: 'KX-BOOK', action: 'sell' as const, side: 'yes' as const, count: 2, limitPrice: 55 };
    const belowLimit = await recordPaperDecision(db, input,
      async () => ({ market: { status: 'active' }, orderbook: { yes: [[50, 10]] } }));
    const noDepth = await recordPaperDecision(db, input,
      async () => ({ market: { status: 'active' }, orderbook: { yes: [] } }));
    expect(belowLimit.status).toBe('no_fill');
    expect(noDepth.status).toBe('no_fill');
    expect(paperSummary(db).no_fill).toBe(2);
    expect(paperSummary(db).open).toBe(0);
  });

  test('logs quote failures and unknown market status as rejections', async () => {
    const db = freshDb();
    const input = { ticker: 'KX-BOOK', action: 'buy' as const, side: 'no' as const, count: 1 };
    expect((await recordPaperDecision(db, input, async () => { throw new Error('offline'); })).status).toBe('rejected');
    expect((await recordPaperDecision(db, input, async () => ({ market: {}, orderbook: { yes: [[50, 1]] } }))).status).toBe('rejected');
    expect(paperSummary(db).rejected).toBe(2);
  });

  test('does not mistake market update time for book freshness', async () => {
    const db = freshDb();
    await recordPaperDecision(db,
      { ticker: 'KX-BOOK', action: 'buy', side: 'yes', count: 1 },
      async () => ({ market: { status: 'active', updated_time: new Date(0).toISOString() }, orderbook: { no_dollars: [['0.6000', '1.00']] } }),
    );
    const row = db.prepare('SELECT quote_age_seconds, fill_rule FROM paper_decisions').get() as { quote_age_seconds: number | null; fill_rule: string };
    expect(row.quote_age_seconds).toBeNull();
    expect(row.fill_rule).toContain('freshness unverified');
  });

  test('rolls back a position if its decision cannot be logged', async () => {
    const db = freshDb();
    db.exec(`CREATE TRIGGER reject_paper_decision BEFORE INSERT ON paper_decisions BEGIN SELECT RAISE(ABORT, 'audit write failed'); END`);
    await expect(recordPaperDecision(db,
      { ticker: 'KX-BOOK', action: 'buy', side: 'yes', count: 1 },
      async () => ({ market: { status: 'active' }, orderbook: { no_dollars: [['0.6000', '1.00']] } }),
    )).rejects.toThrow('audit write failed');
    expect(paperSummary(db).open).toBe(0);
  });
});

// ─── Short economics (review round) ─────────────────────────────────────────
import { describe as ds, expect as es, test as ts2 } from 'bun:test';
import { capitalAtRisk } from '../paper';

ds('paper short economics', () => {
  ts2('seller keeps premium on win, pays complement on loss', () => {
    // Sell 10 YES @ 60¢: win (settles NO) → +$6.00; lose (settles YES) → -$4.00
    const p = { action: 'sell' as const, side: 'yes' as const, count: 10, entry_price: 60 };
    expect(settlePnl(p, 'no')).toBeCloseTo(6);
    expect(settlePnl(p, 'yes')).toBeCloseTo(-4);
  });

  ts2('capital at risk mirrors: buyer stakes price, seller stakes complement', () => {
    expect(capitalAtRisk({ action: 'buy', count: 10, entry_price: 60 })).toBeCloseTo(6);
    expect(capitalAtRisk({ action: 'sell', count: 10, entry_price: 60 })).toBeCloseTo(4);
  });

  ts2('settled sell flows into summary with short capital', async () => {
    const db = freshDb();
    openPaperPosition(db, { ticker: 'KX-S', action: 'sell', side: 'yes', count: 10, priceCents: 60 });
    await settlePaperPositions(db, async () => 'no');
    const s = paperSummary(db);
    expect(s.realized_pnl).toBeCloseTo(6);
    expect(s.capital_settled).toBeCloseTo(4);
    expect(s.roi).toBeCloseTo(1.5);
  });
});
