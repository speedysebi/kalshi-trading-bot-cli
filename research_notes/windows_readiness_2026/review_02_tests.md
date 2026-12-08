# Independent test isolation review

Scope: read-only code review on 2026-12-08. No suite run, credentials inspected, or orders submitted.

## Verdict on the research notes

The concern about `mandate.test.ts` is valid, but broader than the first pass stated. `src/risk/__tests__/mandate.test.ts:1-35` imports `mandate` and `bot-config` before tests run; `src/utils/paths.ts:4` and `src/utils/bot-config.ts:47` bind the config path to the process home at module initialization. Its in-memory DB protects only SQLite, not the real `config.json`. The active owner kill switch makes its default-pass assertion false.

**More urgent:** `src/utils/cache.test.ts:8,47-61` resolves the real `~/.kalshi-bot/cache` and recursively removes the *entire directory* in `beforeEach` and `afterEach`. The suite must never be run with the owner's home, even if the mandate tests are fixed. This is an actual data deletion path, not just test pollution.

`src/__tests__/test-setup.ts` replaces credential environment variables and imports `env.ts`, but does not redirect filesystem paths. `bunfig.toml` preloads it for every unit test, so HOME and USERPROFILE must be set **before** invoking `bun test`; changing them inside a test is too late. Other singleton paths include the default audit log, DLQ, DB, settings, and chat transcript. Most tests use in-memory DBs or temp paths, yet whole-process home isolation is the reliable gate.

## Safe test design

1. Add a PowerShell test runner (or use equivalent CI setup) that creates a fresh temporary home, sets both `HOME` and `USERPROFILE` for the *child Bun process*, confirms `bun -e "console.log(require('node:os').homedir())"` resolves to that exact temporary path, and only then starts `bun test`. Disable telemetry and set demo mode in the child. Ensure `KALSHI_BOT_LIVE_TESTS` is unset, so unit-test credential placeholders remain active. Restore the parent's environment after the child exits. Keep failure logs in the workspace or temp home. Remove the temp directory only after checking its resolved absolute path equals the created path and lies under the intended temp root.
2. Make `mandate.test.ts` deterministic: use a temp home before import, ideally the whole-suite runner above, and explicitly set expected config for tests needing trading enabled. A focused child-process test, patterned on `src/utils/__tests__/bot-config.test.ts:8-26`, is appropriate for corrupt-config and restart scenarios because module state caches config.
3. Avoid making each test redirect `process.env.HOME` after import; `APP_DIR` and `CONFIG_PATH` are module constants. Do not flip the owner's persistent kill switch to satisfy tests.
4. `src/utils/__tests__/bot-config.test.ts:34-47` currently expects fallback defaults when `config.json` is a directory. If config loading becomes strict, update that assertion to match the chosen fail-closed behavior while retaining its original point: a failed save must not mutate the in-memory cache.

## Gates before completion

- In a throwaway home, verify the missing-config first-run policy, an active halt after a new process starts, truncated JSON, unreadable/directory config, and failed/atomic save. Every malformed/unreadable case must block V2 create, batch-create, and amend *before* any `fetch`; cancel should remain available.
- Run `bun run typecheck`, then focused unit tests in the isolated home, then the full `bun test` through the isolated runner. Verify the owner's `~/.kalshi-bot/config.json` and cache are unchanged by comparing before/after hashes or metadata without printing contents.
- Do not run `test:integration`, CLI `buy`/`sell`, or any credentialed demo/live order test in this turn.

## Implementation boundary

The safety fix belongs at the order gate and config storage layer, while the test runner owns whole-process isolation. `cache.test.ts` itself should also be changed to use a test-owned temporary cache directory or a safe test home, so a developer's accidental direct `bun test` cannot remove personal cache data. That defense does not replace the isolated runner because other module paths still point at the process home.
