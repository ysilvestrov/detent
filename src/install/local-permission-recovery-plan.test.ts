import { describe, expect, test } from 'vitest';
import { rebuildPendingPermissionProposal } from './local-permission-recovery-plan.js';
import { sha256 } from '../runtime/contract.js';

describe('pending local permission recovery planning', () => {
  test('fails closed when the saved intent is not covered by exact observations', () => {
    const result = rebuildPendingPermissionProposal({ intent: {} as never, observed: [], delivery: {} as never,
      currentConfig: null, tracked: false, binding: {} as never, capability: {} as never,
      scope: {} as never, pin: {} as never, generationPlan: {} as never, expectedRevision: 1,
      options: { targets: ['agents'], hosts: ['codex-cli'], superpowers: null } });
    expect(result).toMatchObject({ ok: false });
  });

  test('retains an exact current config after-image without inventing a new step', () => {
    const config = Buffer.from('# already written\n');
    const generation = '12345678-1234-4123-8123-123456789abc';
    const result = rebuildPendingPermissionProposal({
      intent: { root: 'C:\\repo', pin: { version: '1.2.3', digest: 'a'.repeat(64), generation, nodeExecutable: 'C:\\node.exe' },
        previousPin: null, previousReceiptHash: null, generation, completed: 1, steps: [{ subject: 'codexConfig', path: '.codex/config.toml', beforeHash: null, afterHash: sha256(config) }],
        ownedBlockHashes: { agents: null, claude: null, configIgnore: 'b'.repeat(64), codexConfig: 'c'.repeat(64) } } as never,
      observed: [{ path: '.codex/config.toml', bytes: config }, { path: 'AGENTS.md', bytes: Buffer.from('unchanged\n') }],
      delivery: { ok: true, actions: [{ kind: 'unchanged', subject: 'block', path: 'AGENTS.md' }], notes: [], devCycleLine: {} },
      currentConfig: config, tracked: false,
      binding: { mainRoot: 'C:\\repo', gitCommonDir: 'C:\\repo\\.git', gitCommonIdentity: { dev: '1', ino: '2' }, gitExecutable: 'C:\\git.exe' },
      capability: { version: '1.2.3', digest: 'a'.repeat(64), reviewers: [{ provider: 'anthropic', id: 'claude', executable: 'C:\\claude.exe', model: 'claude-haiku-5-5' }] },
      scope: { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable: 'C:\\node.exe' },
      pin: { node: 'C:\\node.exe', entrypoint: 'C:\\pkg\\cli.js', registration: 'C:\\reg.json' },
      generationPlan: { kind: 'reuse', previousGeneration: generation, generation }, expectedRevision: 1,
      options: { targets: ['agents'], hosts: ['codex-cli'], superpowers: null },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.edits).toHaveLength(1);
  });
});
