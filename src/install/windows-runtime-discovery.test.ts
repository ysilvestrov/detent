import { expect, test } from 'vitest';
import { discoverWindowsRuntime } from './windows-runtime-discovery.js';

const roots = { checkoutRoots: [], gitRoots: [], tempRoots: [] } as const;

test('does not claim a runtime on a non-Windows host', () => {
  expect(discoverWindowsRuntime({ ...roots, platform: 'linux', env: {} })).toEqual({
    kind: 'needs-action', reason: 'Windows runtime discovery is available only on Windows' });
});

test('requires the caller to supply existing writable exclusions before discovery', () => {
  const result = discoverWindowsRuntime({ ...roots, platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\fixture\\AppData\\Local', PATH: '' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe' });
  expect(result.kind).toBe('needs-action');
  if (result.kind === 'needs-action') expect(result.reason).toMatch(/local application data|missing|canonical/i);
});
