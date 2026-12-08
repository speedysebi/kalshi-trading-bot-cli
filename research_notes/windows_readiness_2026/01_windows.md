# Windows laptop and offline setup research

Scope: local setup while the owner does not want orders. Read-only review on 2026-12-08; no credentials inspected and no orders submitted.

## Prioritized findings

1. **P0: A damaged or unreadable config silently lifts the persistent halt.** `src/utils/bot-config.ts:44` defaults `mandate.kill_switch` to `false`, and `loadBotConfig` catches every read/parse error and returns defaults (`:71-81`). `src/risk/mandate.ts:63,106` relies on that loaded value. A restart after a corrupt `~/.kalshi-bot/config.json` can therefore turn an active halt into trading enabled. This matters even with the current no-credential setup because credentials may be added later. Recommended: make order placement reject when safety config is missing, malformed, or unreadable; preserve startup/read-only operations where useful. Add a restart/corrupt-config fault test using an isolated home, never the owner's DB.

2. **P1: Demo mode in the home `.env` is not a guaranteed launch setting.** `src/utils/env.ts:10-17` gives a CWD `.env` precedence over the home file; dotenv also leaves an already-set process environment value in place by default. `src/tools/kalshi/api.ts:13` selects production unless the effective value is exactly `true`. The launcher at `start-windows.ps1:1-20` does not check or display the effective endpoint. Recommended: display a short startup status with effective demo/live target and kill-switch state, or add an explicit safe mode launcher that forces demo and blocks order commands until intentionally changed. Do not echo key values.

3. **P1: The interactive first run cannot complete without Kalshi credentials.** `src/cli.ts:1059-62` auto-starts the wizard when credentials are absent. `src/setup/wizard.ts:286-90,349-54,358-60` requires an API key and private key before later optional steps. This conflicts with the owner's current request to set up the laptop but defer trading. Recommended: provide a usable offline/read-only entry path or clearly label the partial setup as installed but not account connected. A CLI `--help` path already works.

4. **P2: The launcher only checks for the existence of `node_modules`.** `start-windows.ps1:12-16` skips `bun install --frozen-lockfile` if the directory exists, even when installation is partial or lockfile dependencies changed. Recommended: run Bun's frozen install each launch (it is fast when unchanged), or add a lockfile fingerprint check. Test from a different working directory.

5. **P2: Offline commands still initialize telemetry by default.** `src/index.tsx:21-26` calls telemetry before dispatch; `src/utils/telemetry.ts:17-21,68-90` enables it unless `TELEMETRY_ENABLED=false` and attempts an external POST on exit. This may delay an offline command up to three seconds (`:94-101`) and is surprising for no-credential setup. Recommended: set `TELEMETRY_ENABLED=false` in an explicitly offline launcher mode, or document the environment switch.

6. **P1: A mandate test reads the owner's live config.** `src/risk/__tests__/mandate.test.ts:35-58` creates an in-memory DB but `enforceMandate` still reads the home `config.json` through `src/utils/bot-config.ts:46,71-75`. With the owner's active kill switch, its `small order passes default caps` expectation should fail. Other tests or an agent could unintentionally exercise mutable real settings. `src/utils/__tests__/bot-config.test.ts:8-26` demonstrates the safer isolated-home subprocess pattern. Recommended: inject config into the mandate test or isolate its home before imports; never alter the owner's kill switch to make tests pass.

## Existing strengths

- Bun is the intended Windows-capable runtime; app paths use `node:os.homedir()` and `node:path.join` (`src/utils/paths.ts:1-11`).
- `src/setup/wizard.ts:361-379` accepts quoted Windows PEM paths, and `src/setup/__tests__/wizard-windows.test.ts` covers a path containing spaces.
- The CLI's `kill` command persists a halt, and V2 create/batch/amend call `enforceMandate` (`src/tools/kalshi/orders-v2.ts:139,169,228`). This is useful but should be hardened against config read failure.
- The workspace currently has `start-windows.ps1`; the prior setup established `KALSHI_USE_DEMO=true` in the home `.env` and an active kill switch. Those settings must remain in place during implementation/testing.
