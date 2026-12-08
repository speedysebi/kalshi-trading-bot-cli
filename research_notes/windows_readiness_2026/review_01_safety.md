# Independent safety review

Reviewed the five research notes against `src/utils/bot-config.ts`, `src/risk/mandate.ts`, order call sites, and existing tests. No credentials or exchange endpoints were used.

## Verdict

**Accept the fail-open finding, with a stronger missing-file rule.** An existing malformed, unreadable, or deleted `config.json` can turn `mandate.kill_switch` into its default `false` at restart. The current `loadBotConfig()` catches all errors and defaults, while `getMandateStatus()` accepts only exact `true` as halted. Deletion is indistinguishable from a fresh install, so allowing a missing file at the order boundary preserves the same failure mode. The setup wizard writes a config on completion (`src/setup/wizard.ts:652-653`); requiring a valid file for orders is compatible with that path. Read-only commands may continue using defaults when no file exists.

The `deepMerge()` path also allows a syntactically valid but incomplete or mistyped mandate to inherit `kill_switch: false`. A strict order check must validate an *explicit* Boolean `mandate.kill_switch` and finite positive numeric mandate caps in the on-disk JSON. A file containing `{}` or `{ "mandate": {} }` should block, even though other settings may continue to use defaults. This is a deliberate migration gate for older configs; the remedy should be an explicit operator config action, never automatic enablement.

## Minimal design

1. At `enforceMandate()` (the V2 create/batch/amend chokepoint), read and parse `config.json` from disk **on every placement**, independent of the in-memory config cache. Require a regular readable JSON object with an explicit valid mandate section. Throw `MandateViolation` with a specific config-unavailable/invalid reason before any network POST. This detects damage after a process already cached a trading-enabled setting. Keep cancellation available.
2. Make `loadBotConfig()` distinguish `ENOENT` (first-run defaults for general UI) from parse/read errors; do not silently overwrite a damaged config via `setBotSetting()`. For status display, surface a clear config error rather than "Trading enabled." An explicit admin recovery action can repair it later.
3. Write config to a unique temporary sibling, flush and close it, then rename over the old file on the same volume. Only adopt the new in-memory cache after successful replacement. On failure, remove the temporary file and retain the old config; never unlink the destination first. On Windows, test the replacement path, because an open destination handle can make rename fail. A rename failure is safe if it leaves the old file intact and reports failure.
4. Isolate mandate tests from the owner's home. `src/risk/__tests__/mandate.test.ts` currently opens an in-memory DB but reads the real `~/.kalshi-bot/config.json`; the existing temporary HOME+USERPROFILE child process in `src/utils/__tests__/bot-config.test.ts` is a usable pattern. Avoid testing by toggling the owner's persisted kill switch.

## Acceptance tests, all with throwaway homes and fake/no network

- Missing config; truncated JSON; unreadable path/directory; empty object; missing/invalid `mandate.kill_switch`; invalid numeric cap: each prevents create/batch/amend before `fetch` is called.
- A valid `kill_switch: true` survives a new process and refuses an otherwise valid order. A valid explicit `false` and valid caps passes the mandate when the in-memory settlement DB is healthy.
- Change a once-valid file to malformed JSON after the first status check; the next placement must still refuse (guards against stale cache).
- A failed write retains the old valid file and does not mutate cached settings. A successful write replaces the file and persists across process restart.
- The full test suite leaves the user's home `config.json` byte-identical and the active halt unchanged.

This closes a local fail-open path. It does **not** close the readiness checklist's broader live execution, exchange reconciliation, or strategy-evidence gates.
