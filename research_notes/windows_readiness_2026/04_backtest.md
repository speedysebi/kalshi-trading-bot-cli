# Backtest research: point-in-time and execution

Scope: repo evidence only; no credentials or orders used.

## Findings

1. **Entry P&L assumes a fill at the Octagon snapshot market probability.** `src/commands/backtest.ts:129-160` reads `market_probability` from each contract's historical snapshot and uses it as the executed price for a $1 YES/NO bet. The snapshot contains neither contemporaneous ask/bid depth nor queue/fill evidence (`src/backtest/fetcher.ts:11-29`). The comment at `backtest.ts:148` currently calls this "the price you'd transact at," which overstates what the data establish. Spread, slippage, partial/no fill, and latency are absent. `src/backtest/renderer.ts:28-43` prints fee model but no execution assumption in the headline, so a reader can mistake hypothetical returns for executable returns.

2. **Current universe survives into historical tests.** `src/backtest/discovery.ts:23-40` explicitly documents that the default API universe is today's covered events; events dropped since the decision date disappear. This is survivorship bias. The `local` option is the machine's research history, also non-systematic (`discovery.ts:63-71`). The renderer exposes universe source (`renderer.ts:29-30`), but neither option establishes a frozen point-in-time universe.

3. **Snapshot time is not full information availability.** `src/backtest/fetcher.ts:214-247` selects the latest `captured_at <= targetDate` and enforces an age floor. This is a useful guard, but `HistorySnapshot` (`fetcher.ts:22-37`) lacks source publication time, first-seen time, prediction generation time, and revision ID. Thus it cannot prove `available_at <= decision_at`. No offline code-only fix can create missing provenance.

4. **Fee model is an approximation.** `src/commands/backtest.ts:301-317` defaults to no fee; `--fees taker` applies one generic `0.07*p*(1-p)` per entry and `maker` assumes zero. It omits series-specific fee schedules, rounding, exits, and order type/fill effects. The labels in `src/backtest/renderer.ts:31-43` disclose part of this, but "net P&L" is too strong for the unknown execution and fee regime.

5. **Data gaps can vanish silently.** `src/backtest/discovery.ts:122-137` returns no markets on a Kalshi event GET failure. `src/commands/backtest.ts:112-119` similarly drops an event on history fetch errors other than subscription requirements. Missing coverage is not counted in the final report, so a clean-looking sample may reflect transient errors. The history paging loop (`src/backtest/fetcher.ts:55-107`) checks a missing cursor when `has_more=true` but does not detect a repeated cursor.

## Recommended offline implementation now

Make the backtest label its execution basis explicitly in both human and JSON output: `assumed_fill_at_snapshot_market_probability`, with a concise warning that bid/ask, depth, slippage, no/partial fills, and series fee schedules are unavailable. Correct the overconfident comment at `backtest.ts:148`. Add a focused renderer/JSON contract test. This change is small, truthfully bounds the result, and needs no credentials. Keep actual executable replay as an open readiness gate until point-in-time orderbook and fee data exist.

Also consider a small defensive pagination fix (repeated cursor detection) if an implementer has capacity; it is orthogonal and can be tested with mocked fetch.
