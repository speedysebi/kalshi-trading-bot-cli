# Paper ledger research (2026-12-08)

Scope: local shadow/paper workflow only. No exchange order endpoint or credentials were used.

## Current behavior

- `/paper buy` and `/paper sell` call `recordPaperDecision`; the CLI validates count and optional price first (`src/commands/index.ts:273-292`). The function fetches market and book with GET requests (`src/commands/paper.ts:112-118`).
- Candidates are logged whether filled, unfilled, or rejected. A hypothetical position and its decision are written in one SQLite transaction (`src/commands/paper.ts:141-211`); a write-failure regression test exists (`src/commands/__tests__/paper.test.ts:103-111`).
- The simulation consumes only top-of-book size, with no queue or latency. Fees are a generic estimate and not a series schedule (`src/commands/paper.ts:1-5, 163-185`). The readiness checklist correctly leaves historical quote reconciliation and fee schedules open.
- `quote_age_seconds` is null when the REST book has no timestamp. The code correctly avoids using market `updated_time` as a book timestamp (`src/commands/paper.ts:133-139`, test lines 93-101).

## Prioritized offline-safe changes

1. **Validate at the ledger boundary.** `recordPaperDecision` is exported and accepts `count` and `limitPrice` without its own validation (`src/commands/paper.ts:91-97, 142-146`). Direct callers can pass zero, negative, `NaN`, or out-of-range limits. `Math.min(input.count, top.size)` then permits invalid `filled_count` and a misleading `filled` status (`src/commands/paper.ts:180-181`). Make invalid inputs logged as rejected, with zero fills and no position, or throw before the write; add focused in-memory tests. This is the best small implementation candidate.
2. **Capture response timing accurately.** `observedAt` is taken before both network GETs (`src/commands/paper.ts:147, 157-159`) and used for quote age (`:206`). A slow response undercounts age. Record receipt time after snapshot retrieval, and separately retain decision-start time if latency analysis is wanted. Test using injected fetch delays/fake clock.
3. **Do not infer a fresh quote from no timestamp.** The current null age is honest, but the ledger still assigns hypothetical fills when book time is unknown (`:133-139, :180-184`). Label such fills `unverified freshness` or add a configurable strict mode for prospective shadow evidence. Do not silently convert missing book time to age zero.
4. **Persist evidence for replay.** The decision row captures displayed price/size but not a raw book hash, request/response times, rules revision, or fee schedule ID (`src/db/schema.ts:180-200`). Without those, a later history reconciliation cannot prove achievable fills. Add these as a versioned migration before treating paper P&L as strategy evidence.

## Limits

The generic fee, top-level-only fill, missing queue/latency model, and absent historical quote reconciliation mean paper ROI is a rough forward-test indicator. It does not establish live profitability or readiness to trade.
