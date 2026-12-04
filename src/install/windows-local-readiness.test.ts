import { describe, expect, test, vi } from 'vitest';
import { join, resolve } from 'node:path';
import { checkWindowsLocalReadiness } from './windows-local-readiness.js';

const fixtureRoot = resolve('fixture');
const localAppDataRoot = join(fixtureRoot, 'owner', 'AppData', 'Local');
const dataRoot = join(localAppDataRoot, 'detent');
const root = join(fixtureRoot, 'repo');
const node = join(fixtureRoot, 'tools', 'node.exe');
const digest = 'a'.repeat(64);
const generationDirectory = join(dataRoot, 'packages', '0.5.0', digest, 'gen');
const input = {
  dataRoot,
  binding: { mainRoot: root, gitCommonDir: join(root, '.git'), gitExecutable: join(fixtureRoot, 'tools', 'git.exe'),
    gitCommonIdentity: { dev: '1', ino: '2' } },
  root,
  capability: { version: '0.5.0', digest, reviewers: [] },
  scope: { consumerScope: 'codex-local-project' as const, setupPolicy: 'local-config-v1' as const, nodeExecutable: node },
  pin: { node, entrypoint: join(generationDirectory, 'dist', 'cli.js'),
    registration: join(dataRoot, 'projects', 'x', 'registration.json') },
  generationDirectory,
  env: { LOCALAPPDATA: localAppDataRoot },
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
    const support = vi.fn();
    const result = checkWindowsLocalReadiness({ ...input, selectedHosts: ['codex-cli'] }, {
      discover: () => ({ kind: 'needs-action', reason: 'Codex CLI 0.166.0 executable was not found' }),
      support,
      projectId: () => 'x',
    });
    expect(result).toEqual({ supported: false, reason: 'Codex CLI 0.166.0 executable was not found' });
    expect(support).not.toHaveBeenCalled();
  });

  test('uses the reviewed CLI candidate when hosts are omitted and checks the receipt reviewer', () => {
    const reviewerExecutable = join(fixtureRoot, 'tools', 'claude.exe');
    const candidate = {
      kind: 'candidate' as const,
      evidence: 'windows-workspace-static-paths' as const,
      paths: { nodeExecutable: input.pin.node, gitExecutable: input.binding.gitExecutable,
        reviewerExecutable, codexExecutable: join(fixtureRoot, 'tools', 'codex.exe'), dataRoot: input.dataRoot },
    };
    const support = vi.fn(() => ({ kind: 'candidate-verified' as const,
      evidence: 'windows-workspace-static-paths' as const, nativeProtectionVerified: false as const }));
    const result = checkWindowsLocalReadiness({ ...input, selectedHosts: [],
      capability: { ...input.capability, reviewers: [{ provider: 'anthropic', id: 'claude', executable: reviewerExecutable, model: 'claude-haiku-5-5' }] },
    }, { discover: () => candidate, support, projectId: () => 'x' });
    expect(result).toEqual({ supported: true, evidence: 'windows-workspace-static-paths' });
    expect(support).toHaveBeenCalledWith(expect.objectContaining({ host: 'codex-cli', localAppDataRoot }));
  });
});
