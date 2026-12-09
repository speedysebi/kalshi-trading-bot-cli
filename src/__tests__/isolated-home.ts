import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

/** Run filesystem tests in a child process before appPath() binds the home. */
export function runInIsolatedHome<T>(script: string): T {
  const tempRoot = realpathSync(tmpdir());
  const home = mkdtempSync(join(tempRoot, 'kalshi-unit-'));
  try {
    const child = Bun.spawnSync([process.execPath, '-e', script], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        KALSHI_BOT_LIVE_TESTS: '',
        KALSHI_API_KEY: '',
        KALSHI_PRIVATE_KEY: '',
        KALSHI_PRIVATE_KEY_FILE: '',
        OCTAGON_API_KEY: '',
        TELEMETRY_ENABLED: 'false',
        KALSHI_USE_DEMO: 'true',
      },
    });
    if (child.exitCode !== 0) {
      throw new Error(`isolated child failed: ${child.stderr.toString().slice(0, 500)}`);
    }
    const line = child.stdout.toString().split(/\r?\n/).find((entry) => entry.startsWith('RESULT'));
    if (!line) throw new Error(`isolated child produced no result: ${child.stderr.toString().slice(0, 500)}`);
    return JSON.parse(line.slice('RESULT'.length)) as T;
  } finally {
    // Never recursively delete a path unless it resolves inside the temp root.
    const resolved = realpathSync(home);
    if (!resolved.startsWith(tempRoot + sep)) throw new Error('test home escaped the temp root');
    rmSync(resolved, { recursive: true, force: true });
  }
}
