import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mandate = {
  kill_switch: false,
  kill_reason: '',
  max_contracts_per_order: 100,
  max_notional_per_order: 100,
  max_daily_loss: 50,
};

function tempHome(): { home: string; configPath: string } {
  const home = mkdtempSync(join(tmpdir(), 'kalshi-mandate-'));
  const dir = join(home, '.kalshi-bot');
  mkdirSync(dir);
  return { home, configPath: join(dir, 'config.json') };
}

function check(home: string, damageAfterCache = false): { allowed: boolean; error: string } {
  const code = `
    const { getDb } = await import(${JSON.stringify(join(process.cwd(), 'src/db/index.ts'))});
    const { enforceMandate } = await import(${JSON.stringify(join(process.cwd(), 'src/risk/mandate.ts'))});
    const { loadBotConfig } = await import(${JSON.stringify(join(process.cwd(), 'src/utils/bot-config.ts'))});
    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    getDb(':memory:');
    ${damageAfterCache ? `loadBotConfig(); writeFileSync(join(process.env.HOME, '.kalshi-bot', 'config.json'), '{');` : ''}
    let allowed = false, error = '';
    try {
      enforceMandate([{ ticker: 'TEST', side: 'bid', count: '1.00', price: '0.5000', time_in_force: 'good_till_canceled', self_trade_prevention_type: 'taker_at_cross' }]);
      allowed = true;
    } catch (e) { error = String(e.message); }
    console.log('RESULT' + JSON.stringify({ allowed, error }));
  `;
  const proc = Bun.spawnSync(['bun', '-e', code], {
    env: { ...process.env, HOME: home, USERPROFILE: home, TELEMETRY_ENABLED: 'false' },
  });
  const line = proc.stdout.toString().split('\n').find((value) => value.startsWith('RESULT'));
  if (!line) throw new Error(proc.stderr.toString().slice(0, 400));
  return JSON.parse(line.slice(6));
}

describe('persisted order mandate', () => {
  test('missing, malformed, and incomplete config reject an order', () => {
    const { home, configPath } = tempHome();
    expect(check(home).error).toContain('missing');
    writeFileSync(configPath, '{');
    expect(check(home).error).toContain('invalid JSON');
    writeFileSync(configPath, '{}');
    expect(check(home).error).toContain('mandate is missing');
    writeFileSync(configPath, JSON.stringify({ mandate: { ...mandate, max_daily_loss: 0 } }));
    expect(check(home).error).toContain('max_daily_loss is invalid');
  });

  test('explicit persisted halt refuses; explicit valid mandate passes', () => {
    const { home, configPath } = tempHome();
    writeFileSync(configPath, JSON.stringify({ mandate: { ...mandate, kill_switch: true } }));
    expect(check(home).error).toContain('kill switch is ACTIVE');
    writeFileSync(configPath, JSON.stringify({ mandate }));
    expect(check(home).allowed).toBe(true);
  });

  test('disk damage after config was cached still refuses', () => {
    const { home, configPath } = tempHome();
    writeFileSync(configPath, JSON.stringify({ mandate }));
    expect(check(home, true).error).toContain('invalid JSON');
    expect(readFileSync(configPath, 'utf8')).toBe('{');
  });
});
