import { join, resolve, sep } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createLocalPermissionPreparer, deriveLocalPermissionPin, type LocalPermissionAssemblyEnvironment } from './local-permission-assembly.js';

describe('local permission assembly', () => {
  test('derives native exact package and registration paths from the authorized generation', () => {
    const root = resolve('repo');
    const dataRoot = resolve('protected-detent');
    const binding = { mainRoot: root, gitCommonDir: join(root, '.git'), gitCommonIdentity: { dev: '1', ino: '2' }, gitExecutable: resolve('git.exe') };
    const pin = deriveLocalPermissionPin(dataRoot, binding,
      { version: '1.2.3', digest: 'a'.repeat(64), reviewers: [] },
      { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable: resolve('node.exe') },
      { kind: 'publish', previousGeneration: null, generation: '12345678-1234-4123-8123-123456789abc' });
    expect(pin.entrypoint).toBe(join(dataRoot, 'packages', '1.2.3', 'a'.repeat(64), '12345678-1234-4123-8123-123456789abc', 'dist', 'cli.js'));
    expect(pin.registration).toContain(`${sep}projects${sep}`);
  });
  test('exposes an internal preparer contract without enabling unsupported permission', async () => {
    const calls: string[] = [];
    const env = {
      root: 'root',
      binding: {} as never,
      tracked: false,
      dataRoot: 'data',
      capability: {} as never,
      scope: {} as never,
      snapshot: {} as never,
      readRecord: () => null,
      refresh: async () => { calls.push('refresh'); return { plan: { ok: true, actions: [], notes: [], devCycleLine: {} }, before: {}, tracked: false }; },
      support: () => { calls.push('support'); },
      verifyLocal: async () => { calls.push('verify'); return {} as never; },
      prepareDataRoot: () => { calls.push('prepare'); },
    } satisfies LocalPermissionAssemblyEnvironment;

    const preparer = createLocalPermissionPreparer(env);
    expect(preparer).toBeTypeOf('function');
    expect(calls).toEqual([]);
  });

  test('fails closed before any refresh when the install root is not the checked root', async () => {
    const calls: string[] = [];
    const env = {
      root: 'checked-root', binding: {} as never, tracked: false, dataRoot: 'data', capability: {} as never,
      scope: {} as never, snapshot: {} as never, readRecord: () => null,
      refresh: async () => { calls.push('refresh'); return { plan: { ok: true, actions: [], notes: [], devCycleLine: {} }, before: {}, tracked: false }; },
      support: () => { calls.push('support'); }, verifyLocal: async () => { calls.push('verify'); return {} as never; },
      prepareDataRoot: () => { calls.push('prepare'); },
    } satisfies LocalPermissionAssemblyEnvironment;
    const preparer = createLocalPermissionPreparer(env);
    await expect(preparer({ root: 'other-root', hosts: [] } as never)).rejects.toThrow(/checked root/i);
    expect(calls).toEqual([]);
  });
});
