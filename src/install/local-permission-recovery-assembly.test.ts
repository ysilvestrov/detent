import { describe, expect, test } from 'vitest';
import { recoverAssembledPendingLocalPermission, type LocalPermissionRecoveryAssemblyEnvironment } from './local-permission-recovery-assembly.js';

describe('pending local permission recovery assembly', () => {
  test('rejects a missing matching intent before refresh or verification', async () => {
    const calls: string[] = [];
    const env = { dataRoot: 'data', root: 'root', binding: {} as never, capability: {} as never, scope: {} as never,
      pin: {} as never, generationPlan: {} as never, intent: {} as never, expectedRevision: 1,
      options: { targets: ['agents'], hosts: ['codex-cli'], superpowers: null },
      refresh: async () => { calls.push('refresh'); return {} as never; }, support: () => { calls.push('support'); } } satisfies LocalPermissionRecoveryAssemblyEnvironment;
    await expect(recoverAssembledPendingLocalPermission(env, { checkoutIntent: null } as never, {} as never)).rejects.toThrow(/pending checkout intent/i);
    expect(calls).toEqual([]);
  });
});
