# Independent paper-ledger review

Reviewed all five research notes and `src/commands/paper.ts`, `src/commands/index.ts`, `src/commands/help.ts`, `src/db/schema.ts`, and paper tests. No exchange requests or code changes.

## Decision

**Accept the input-validation finding.** The CLI's `validateTradeArgs` checks an integer count above zero and integer cent price from 1 to 99 (`help.ts:756-783`), but `recordPaperDecision` is exported and has no equivalent check (`paper.ts:91-97,142-146`). A direct caller with a negative count can reach `Math.min(input.count, top.size)`, producing a negative `filled_count` with a `filled` status (`paper.ts:180-181`). SQLite has no nonnegative check on `paper_decisions.filled_count` (`schema.ts:185-201`).

**Implement the narrow boundary fix:** At the start of `recordPaperDecision`, reject invalid count and limit price *before* calling the snapshot fetcher or writing to SQLite. Use `Number.isSafeInteger(input.count) && input.count > 0`; for a supplied limit use `Number.isInteger(input.limitPrice) && input.limitPrice >= 1 && input.limitPrice <= 99`. Throw a clear `RangeError` or `TypeError`. This matches CLI validation and the method's promise to record every **valid** candidate. No rejected decision row is required for malformed API arguments; those are caller errors, unlike a valid candidate rejected by an unavailable market or quote.

Focused acceptance test: in an in-memory database, call `recordPaperDecision` with `0`, `-1`, `NaN`, a fractional count, and invalid limits such as `0`, `100`, and `NaN`. Assert each rejects before the injected snapshot fetcher runs and leaves `paper_decisions` and `paper_positions` empty. Keep the existing valid-fill and transaction-rollback tests.

## Timestamp and quote freshness

**Accept the timestamp observation, with a refinement.** `observedAt` is captured before the awaited market/book fetch (`paper.ts:147,157-159`) and is used for `quote_age_seconds` (`:206`). A delayed fetch therefore understates quote age. Preserve `observed_at` as decision-start time and capture a separate receipt timestamp immediately after `fetchSnapshot` resolves for the age calculation. A deterministic fake clock or injected `Date.now` sequence can verify this without waiting. Do not set `quote_at` to receipt time; it should remain the book's claimed time.

**Defer strict missing-timestamp rejection.** `quoteTimestamp` deliberately returns undefined when the REST book has no timestamp (`paper.ts:132-139`), and the ledger stores null age (`:206`); the current behavior is honest on that field. Rejecting every unknown-age book would disable much of the current paper flow. If implementation capacity permits, make the fill rule explicitly say freshness is unverified when `quoteAt` is absent. This is a disclosure, not proof of an executable fill.

Generic fees, top-of-book-only size, and lack of historical quote reconciliation remain open readiness limits. The paper ledger must not be presented as live trading evidence.
