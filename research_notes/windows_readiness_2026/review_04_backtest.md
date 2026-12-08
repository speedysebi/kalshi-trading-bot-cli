# Backtest findings review

Reviewed the five research notes, `src/commands/backtest.ts`, `src/backtest/{types,metrics,renderer}.ts`, README, and command help. No credentials or orders were used.

## Verdict

Accept the finding that the reported P&L assumes entry at Octagon's snapshot `market_probability`. `src/commands/backtest.ts:137-165` calculates capital and P&L from `marketThen`, which comes from the per-outcome snapshot. It has no historical executable bid/ask or depth. The comment at `backtest.ts:148` says this is the price one would transact at; that assertion is unsupported. `src/backtest/renderer.ts:28-43` discloses the fee model but not the entry execution assumption, including in the empty-result and subscription-notice branches that return early.

The research note is slightly imprecise in calling the snapshot's market probability a trading price. It is a **model input/observed market probability** from Octagon's snapshot; no documented mapping to a filled order is present. The result should say `assumed fill at snapshot market probability` and warn that spread, depth, slippage, latency, and no/partial fill are unmodeled. `--fees taker` adds an approximate entry fee, but does not make the P&L executable. Resolved outcomes establish settlement labels, not historical fills; unresolved rows additionally mark to a current price that can reverse.

## Narrow implementation

1. Add a required, additive `execution_assumption: 'assumed_fill_at_snapshot_market_probability'` field to `BacktestResult` in `src/backtest/types.ts`, populate it in `handleBacktest` in `src/commands/backtest.ts`, and add it to `computeMetrics`'s `Omit<BacktestResult, ...>` list. Keep all existing JSON fields and CSV columns unchanged.
2. Add a short `Execution: assumed fill at Octagon snapshot market probability; bid/ask, depth, slippage and no/partial fills not modeled.` line in `formatBacktestHuman` just after `Fee model`, before either early return. This appears even when no rows qualify, so the output contract is consistent.
3. Correct the comment at `backtest.ts:148`. Update the backtest help text (`src/commands/help.ts:123-152`) and the methodology section in README (`README.md:380-410`). In that same README paragraph, remove the outdated claim that the volume gate falls back to Kalshi lifetime volume; the code now drops those rows (`backtest.ts:141-146`).

Do not relabel `flat_bet_pnl_net` as executable net return or change the underlying calculation in this pass. Avoid adding a CSV metadata/comment line because that would break existing CSV readers. If the output format later gets a versioned schema, include the execution assumption there too.

## Focused verification

- A renderer test with a minimal typed `BacktestResult` checks the header line, including the no-data/early-return path.
- Typecheck verifies `handleBacktest` populates the required JSON field and all fixtures compile.
- Inspect a serialized response to confirm the field is at `data.execution_assumption` while existing fields remain.
- Run tests with isolated `HOME` and `USERPROFILE`: review_02_tests found that the existing cache tests recursively delete a path under the owner's real home.

This labeling is an honesty fix only. Point-in-time universe completeness, source availability timestamps, executable fill simulation, series fees, and dropped-event accounting remain open readiness work.
