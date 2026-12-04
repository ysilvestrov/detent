import { expect, test } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverWindowsRuntime } from './windows-runtime-discovery.js';

const roots = { checkoutRoots: [], gitRoots: [], tempRoots: [] } as const;

test('does not claim a runtime on a non-Windows host', () => {
  expect(discoverWindowsRuntime({ ...roots, platform: 'linux', env: {} })).toEqual({
    kind: 'needs-action', reason: 'Windows runtime discovery is available only on Windows' });
});

test.skipIf(process.platform !== 'win32')('requires the caller to supply existing writable exclusions before discovery', () => {
  const localAppData = mkdtempSync(join(tmpdir(), 'detent-runtime-discovery-'));
  try {
    const canonicalLocalAppData = realpathSync.native(localAppData);
    const result = discoverWindowsRuntime({
      ...roots, env: { LOCALAPPDATA: canonicalLocalAppData, PATH: '' },
      checkoutRoots: [join(canonicalLocalAppData, 'missing-checkout')],
    });

    expect(result).toEqual({ kind: 'needs-action', reason: 'writable exclusion 1 is missing' });
  } finally {
    rmSync(localAppData, { recursive: true, force: true });
  }
});
