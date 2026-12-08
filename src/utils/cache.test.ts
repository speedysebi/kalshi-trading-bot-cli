import { describe, test, expect } from 'bun:test';
import { join } from 'node:path';
import { buildCacheKey } from './cache.js';
import { runInIsolatedHome } from '../__tests__/isolated-home.js';

function runCacheCase(caseName: string): { data?: unknown; url?: string; miss?: boolean; fileExists?: boolean } {
  const modulePath = join(import.meta.dir, 'cache.ts');
  const script = `
    const { existsSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { homedir } = await import('node:os');
    const { buildCacheKey, readCache, writeCache } = await import(${JSON.stringify(modulePath)});
    const endpoint = '/prices/';
    const params = { ticker: 'AAPL', start_date: '2024-01-01', end_date: '2024-12-31', interval: 'day', interval_multiplier: 1 };
    const url = 'https://api.financialdatasets.ai/prices/?ticker=AAPL&start_date=2024-01-01&end_date=2024-12-31';
    const filepath = join(homedir(), '.kalshi-bot', 'cache', buildCacheKey(endpoint, params));
    let result;
    switch (${JSON.stringify(caseName)}) {
      case 'roundtrip': {
        const data = { prices: [{ open: 100, close: 105, high: 106, low: 99 }] };
        writeCache(endpoint, params, data, url);
        const cached = readCache(endpoint, params);
        result = { data: cached?.data, url: cached?.url };
        break;
      }
      case 'miss':
        result = { miss: readCache(endpoint, params) === null };
        break;
      case 'corrupt':
      case 'invalid': {
        mkdirSync(join(homedir(), '.kalshi-bot', 'cache', 'prices'), { recursive: true });
        writeFileSync(filepath, ${JSON.stringify(caseName)} === 'corrupt' ? '{ broken json!!!' : JSON.stringify({ wrong: 'shape' }));
        result = { miss: readCache(endpoint, params) === null, fileExists: existsSync(filepath) };
        break;
      }
    }
    console.log('RESULT' + JSON.stringify(result));
  `;
  return runInIsolatedHome(script);
}

// ---------------------------------------------------------------------------
// buildCacheKey
// ---------------------------------------------------------------------------

describe('buildCacheKey', () => {
  test('produces the same key regardless of param insertion order', () => {
    const paramsA = { ticker: 'AAPL', start_date: '2024-01-01', end_date: '2024-12-31', interval: 'day', interval_multiplier: 1 };
    const paramsB = { interval_multiplier: 1, end_date: '2024-12-31', ticker: 'AAPL', interval: 'day', start_date: '2024-01-01' };
    expect(buildCacheKey('/prices/', paramsA)).toBe(buildCacheKey('/prices/', paramsB));
  });

  test('sorts array values without mutating the original', () => {
    const items = ['Item-7', 'Item-1', 'Item-1A'];
    const original = [...items];
    buildCacheKey('/filings/items/', { ticker: 'AAPL', item: items });
    expect(items).toEqual(original); // not mutated
  });

  test('produces different keys for different params', () => {
    const keyA = buildCacheKey('/prices/', { ticker: 'AAPL', start_date: '2024-01-01', end_date: '2024-06-30' });
    const keyB = buildCacheKey('/prices/', { ticker: 'AAPL', start_date: '2024-01-01', end_date: '2024-12-31' });
    expect(keyA).not.toBe(keyB);
  });

  test('includes ticker prefix for readable filenames', () => {
    const key = buildCacheKey('/prices/', { ticker: 'AAPL', start_date: '2024-01-01', end_date: '2024-12-31' });
    expect(key).toMatch(/^prices\/AAPL_/);
    expect(key).toMatch(/\.json$/);
  });

  test('omits undefined and null params', () => {
    const keyA = buildCacheKey('/prices/', { ticker: 'AAPL', start_date: '2024-01-01', end_date: '2024-12-31', limit: undefined });
    const keyB = buildCacheKey('/prices/', { ticker: 'AAPL', start_date: '2024-01-01', end_date: '2024-12-31' });
    expect(keyA).toBe(keyB);
  });
});

// ---------------------------------------------------------------------------
// readCache / writeCache round-trip
// ---------------------------------------------------------------------------

describe('readCache / writeCache', () => {
  test('round-trips data through write then read', () => {
    const data = { prices: [{ open: 100, close: 105, high: 106, low: 99 }] };
    const url = 'https://api.financialdatasets.ai/prices/?ticker=AAPL&start_date=2024-01-01&end_date=2024-12-31';
    const cached = runCacheCase('roundtrip');
    expect(cached.data).toEqual(data);
    expect(cached.url).toBe(url);
  });

  test('returns null on cache miss (no file)', () => {
    expect(runCacheCase('miss').miss).toBe(true);
  });

  test('returns null and removes file when cache entry is corrupted JSON', () => {
    const result = runCacheCase('corrupt');
    expect(result.miss).toBe(true);
    expect(result.fileExists).toBe(false);
  });

  test('returns null and removes file when cache entry has invalid structure', () => {
    const result = runCacheCase('invalid');
    expect(result.miss).toBe(true);
    expect(result.fileExists).toBe(false);
  });
});
