import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SetupWizardController } from '../wizard.js';

describe('setup private key file input', () => {
  const created: string[] = [];
  afterEach(() => {
    for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('accepts a quoted Windows path with spaces', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kalshi key '));
    created.push(dir);
    const keyFile = join(dir, 'test key.pem');
    writeFileSync(keyFile, 'test fixture');
    const wizard = new SetupWizardController(() => {}, () => {});
    wizard.start();
    wizard['handlePrivateKeySubmit'](`"${keyFile}"`);
    expect(wizard.state).toBe('octagon_api_key');
    expect(process.env.KALSHI_PRIVATE_KEY_FILE).toBe(keyFile);
    wizard.cancel();
  });
});
