import { describe, test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * bot-config resolves its path from homedir() at module load, and caches the
 * config in module state. Both make it unsafe to exercise in-process, so each
 * case runs in a child bun with HOME pointed at a throwaway directory.
 */
function runInTempHome(home: string): { threw: boolean; after: unknown; readFailed: boolean } {
  const script = `
    const { setBotSetting, getBotSetting } = await import(${JSON.stringify(join(process.cwd(), 'src/utils/bot-config.ts'))});
    let threw = false;
    try { setBotSetting('risk.kelly_multiplier', '0.25'); } catch { threw = true; }
    let after;
    let readFailed = false;
    try { after = getBotSetting('risk.kelly_multiplier'); } catch { readFailed = true; }
    console.log('RESULT' + JSON.stringify({ threw, after, readFailed }));
  `;
  const proc = Bun.spawnSync(['bun', '-e', script], {
    // os.homedir() reads USERPROFILE on Windows and HOME elsewhere; set both so
    // the child never touches the real ~/.kalshi-bot/config.json.
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  const line = proc.stdout.toString().split('\n').find((l) => l.startsWith('RESULT'));
  if (!line) throw new Error(`child produced no result: ${proc.stderr.toString().slice(0, 400)}`);
  return JSON.parse(line.slice('RESULT'.length));
}

describe('setBotSetting', () => {
  test('a successful write persists the new value', () => {
    const home = mkdtempSync(join(tmpdir(), 'kalshi-cfg-ok-'));
    const result = runInTempHome(home);
    expect(result.threw).toBe(false);
    expect(result.after).toBe(0.25);
  });

  test('a failed write neither persists nor retains the new value', () => {
    const home = mkdtempSync(join(tmpdir(), 'kalshi-cfg-fail-'));
    // An unreadable config must not be silently replaced with trading-enabled defaults.
    mkdirSync(join(home, '.kalshi-bot', 'config.json'), { recursive: true });

    const result = runInTempHome(home);
    expect(result.threw).toBe(true);
    expect(result.readFailed).toBe(true);
  });
});
