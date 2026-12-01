import { describe, expect, test, vi } from 'vitest';
import { checkWindowsLocalReadiness } from './windows-local-readiness.js';

const input = {
  dataRoot: 'C:\\Users\\owner\\AppData\\Local\\detent',
  binding: { mainRoot: 'C:\\repo', gitCommonDir: 'C:\\repo\\.git', gitExecutable: 'C:\\tools\\git.exe',
    gitCommonIdentity: { dev: '1', ino: '2' } },
  root: 'C:\\repo',
  capability: { version: '0.5.0', digest: 'a'.repeat(64), reviewers: [] },
  scope: { consumerScope: 'codex-local-project' as const, setupPolicy: 'local-config-v1' as const, nodeExecutable: 'C:\\tools\\node.exe' },
  pin: { node: 'C:\\tools\\node.exe', entrypoint: 'C:\\Users\\owner\\AppData\\Local\\detent\\packages\\0.5.0\\' + 'a'.repeat(64) + '\\gen\\dist\\cli.js',
    registration: 'C:\\Users\\owner\\AppData\\Local\\detent\\projects\\x\\registration.json' },
  generationDirectory: 'C:\\Users\\owner\\AppData\\Local\\detent\\packages\\0.5.0\\' + 'a'.repeat(64) + '\\gen',
  selectedHosts: ['codex-desktop'] as const,
};

describe('Windows local readiness adapter', () => {
  test('does not claim support for a non-candidate host', () => {
    const discover = vi.fn();
    const result = checkWindowsLocalReadiness(input, { discover, support: vi.fn(), projectId: () => 'x' });
    expect(result).toEqual({ supported: false, reason: 'the reviewed Windows candidate supports codex-cli only' });
    expect(discover).not.toHaveBeenCalled();
  });

  test('reports the exact discovery reason without invoking support', () => {
    const result = checkWindowsLocalReadiness({ ...input, selectedHosts: ['codex-cli'] }, {
      discover: () => ({ kind: 'needs-action', reason: 'Codex CLI 0.166.0 executable was not found' }),
      support: vi.fn(),
      projectId: () => 'x',
    });
    expect(result).toEqual({ supported: false, reason: 'Codex CLI 0.166.0 executable was not found' });
  });

  test('uses the reviewed CLI candidate when hosts are omitted and checks the receipt reviewer', () => {
    const reviewerExecutable = 'C:\\tools\\claude.exe';
    const candidate = {
      kind: 'candidate' as const,
      evidence: 'windows-workspace-static-paths' as const,
      paths: { nodeExecutable: input.pin.node, gitExecutable: input.binding.gitExecutable,
        reviewerExecutable, codexExecutable: 'C:\\tools\\codex.exe', dataRoot: input.dataRoot },
    };
    const support = vi.fn(() => ({ kind: 'candidate-verified' as const,
      evidence: 'windows-workspace-static-paths' as const, nativeProtectionVerified: false as const }));
    const result = checkWindowsLocalReadiness({ ...input, selectedHosts: [],
      capability: { ...input.capability, reviewers: [{ provider: 'anthropic', id: 'claude', executable: reviewerExecutable, model: 'claude-haiku-5-5' }] },
    }, { discover: () => candidate, support, projectId: () => 'x' });
    expect(result).toEqual({ supported: true, evidence: 'windows-workspace-static-paths' });
    expect(support).toHaveBeenCalledWith(expect.objectContaining({ host: 'codex-cli', localAppDataRoot: 'C:\\Users\\owner\\AppData\\Local' }));
  });
});
