import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { existsSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InstallPermissionContext } from '../commands/install.js';
import type { LocalPermissionAssemblyEnvironment } from './local-permission-assembly.js';

const mocks = vi.hoisted(() => ({
  discover: vi.fn(), inspect: vi.fn(), locate: vi.fn(), readRecord: vi.fn(), snapshot: vi.fn(),
  exec: vi.fn(), path: vi.fn(), trees: vi.fn(), identity: vi.fn(), observe: vi.fn(), support: vi.fn(),
  recover: vi.fn(), rebuildRecovery: vi.fn(), verifyGeneration: vi.fn(),
  environment: undefined as LocalPermissionAssemblyEnvironment | undefined,
}));
vi.mock('../runtime/project-record.js', async importOriginal => ({ ...(await importOriginal()), scopeHashFor: () => 'scope-hash' }));
vi.mock('../runtime/store.js', () => ({ verifyProtectedGeneration: mocks.verifyGeneration }));
vi.mock('./local-permission-recovery-assembly.js', () => ({ recoverAssembledPendingLocalPermission: mocks.recover }));
vi.mock('./local-permission-recovery-plan.js', () => ({ rebuildPendingPermissionProposal: mocks.rebuildRecovery }));
vi.mock('./windows-runtime-discovery.js', () => ({ discoverWindowsRuntime: mocks.discover }));
vi.mock('./binding.js', () => ({ inspectCheckout: mocks.inspect }));
vi.mock('./local-project-state.js', () => ({ locateLocalProjectState: mocks.locate, readProtectedProjectRecord: mocks.readRecord }));
vi.mock('../runtime/contract.js', () => ({ snapshotPackage: mocks.snapshot }));
vi.mock('../mcp/git-process.js', () => ({ execGitFile: mocks.exec }));
vi.mock('../mcp/git-metadata.js', () => ({ canonicalGitPath: mocks.path, canonicalWorktreeList: mocks.trees, commonMetadataIdentity: mocks.identity }));
vi.mock('../commands/install.js', () => ({ observeInstallCheckout: mocks.observe }));
vi.mock('./windows-profile-support.js', () => ({ checkWindowsWorkspaceSupport: mocks.support }));
vi.mock('./local-permission-assembly.js', () => ({ deriveLocalPermissionPin: () => ({ node: 'node.exe', entrypoint: 'entry', registration: 'registration' }), createLocalPermissionPreparer: (environment: LocalPermissionAssemblyEnvironment) => {
  mocks.environment = environment;
  return async () => ({ input: {}, deps: {} });
} }));
import { prepareWindowsInstallFromHost } from './windows-install-preparer.js';

let root: string;
let context: InstallPermissionContext;
const binding = { mainRoot: 'main', gitCommonDir: 'common', gitExecutable: 'verified-git.exe', gitCommonIdentity: { dev: '1', ino: '2' } };
beforeEach(() => {
  vi.resetAllMocks();
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-preparer-')));
  context = { root, hosts: ['codex-cli'], opts: { targets: ['agents'], permissions: 'ask', dryRun: false },
    plan: { ok: true, actions: [], notes: [], devCycleLine: {} }, before: {} };
  mocks.snapshot.mockReturnValue({ contract: { version: '1.0.0', digest: 'digest' } });
  mocks.discover.mockReturnValue({ kind: 'candidate', paths: {
    dataRoot: join(root, 'absent-data'), gitExecutable: binding.gitExecutable,
    nodeExecutable: 'node.exe', codexExecutable: 'codex.exe', reviewerExecutable: 'claude.exe',
  } });
  mocks.locate.mockReturnValue({ status: 'found', binding });
  mocks.inspect.mockResolvedValue({ root, binding });
  mocks.readRecord.mockReturnValue(null);
  mocks.path.mockImplementation(async (_git, _root, field) => field === '--show-toplevel' ? root : binding.gitCommonDir);
  mocks.trees.mockResolvedValue(['main', root, 'sibling']);
  mocks.identity.mockResolvedValue(binding.gitCommonIdentity);
  mocks.exec.mockResolvedValue(Buffer.from('.codex/config.toml\0'));
  mocks.observe.mockReturnValue({ plan: { ok: true }, before: {}, tracked: false });
  mocks.support.mockReturnValue({ kind: 'candidate-verified' });
});
afterEach(() => rmdirSync(root));

async function prepare() {
  await prepareWindowsInstallFromHost(context, { home: root, packageRoot: root, knownTempRoots: [] });
  return mocks.environment!;
}

describe('Windows host permission preparation', () => {
  test('uses the verified Git for tracked checks and preserves ordinary observation', async () => {
    const environment = await prepare();
    const refreshed = await environment.refresh({ context, record: null });
    expect(refreshed.tracked).toBe(true);
    expect(refreshed.before).toEqual({});
    expect(mocks.inspect).toHaveBeenCalledWith(root, binding.gitExecutable, binding.mainRoot);
    expect(mocks.exec).toHaveBeenCalledWith(binding.gitExecutable,
      ['-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false', 'ls-files', '--cached', '-z', '--', ':(icase,literal).codex/config.toml'],
      expect.objectContaining({ cwd: root, timeout: 5000, maxBuffer: 1024 * 1024 }));
  });

  test('checks every known worktree and derives the exact generation layout without creating storage', async () => {
    const environment = await prepare();
    mocks.exec.mockResolvedValue(Buffer.alloc(0));
    mocks.readRecord.mockReturnValue({ record: { worktrees: [{ root: 'registered-only' }] } });
    await environment.support({ generationPlan: { generation: 'generation' }, pin: { entrypoint: 'entry', registration: 'registration' }, phase: 'before' } as Parameters<typeof environment.support>[0]);
    expect(mocks.support).toHaveBeenCalledWith(expect.objectContaining({
      registeredCheckoutRoots: ['main', root, 'sibling', 'registered-only'], knownGitRoots: ['common'],
      generationDirectory: join(environment.dataRoot, 'packages', '1.0.0', 'digest', 'generation'),
    }));
    expect(existsSync(environment.dataRoot)).toBe(false);
  });

  test('refuses a changed common metadata identity during locked refresh', async () => {
    const environment = await prepare();
    mocks.identity.mockResolvedValue({ dev: '1', ino: '3' });
    await expect(environment.refresh({ context, record: null })).rejects.toThrow('Git common directory identity changed');
  });
  test('returns a deferred recovery callback for an exact initial intent without running recovery', async () => {
    mocks.exec.mockResolvedValue(Buffer.alloc(0));
    const intent = { id: 'intent', root, previousPin: null, previousReceiptHash: null, revokedAt: null,
      scopeHash: 'scope-hash', pin: { version: '1.0.0', digest: 'digest', nodeExecutable: 'node.exe', generation: 'generation' },
      steps: [{ path: '.codex/config.toml' }] };
    const record = { checkoutIntent: intent, revision: 3, enabled: true, revokedAt: null, cleanupPending: [], checkoutReceipts: [], checkoutCleanup: [],
      scopes: [{ scopeHash: 'scope-hash', version: '1.0.0', digest: 'digest', setupPolicy: 'local-config-v1', nodeExecutable: 'node.exe' }],
      worktrees: [{ root, state: 'pending', version: '1.0.0', digest: 'digest' }] };
    mocks.readRecord.mockReturnValue({ record });
    mocks.observe.mockReturnValue({ plan: { ok: true }, before: { '.codex/config.toml': null } });
    mocks.verifyGeneration.mockReturnValue('published-generation');
    mocks.rebuildRecovery.mockReturnValue({ ok: true });
    mocks.recover.mockResolvedValue({ status: 'recovered' });
    const result = await prepareWindowsInstallFromHost(context, { home: root, packageRoot: root, knownTempRoots: [] });
    expect(result.decision).toBe('recover');
    expect(mocks.recover).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'absent-data'))).toBe(false);
    if (result.decision !== 'recover') throw new Error('expected recovery');
    await result.run();
    expect(mocks.recover).toHaveBeenCalledWith(expect.objectContaining({ root, intent }), record,
      { generation: 'generation', directory: 'published-generation' });
  });

  test('keeps unsupported pending history behind the guarded callback', async () => {
    mocks.readRecord.mockReturnValue({ record: { checkoutIntent: { root, previousPin: {} }, scopes: [], revokedAt: null,
      cleanupPending: [], checkoutReceipts: [], checkoutCleanup: [] } });
    const result = await prepareWindowsInstallFromHost(context, { home: root, packageRoot: root, knownTempRoots: [] });
    expect(result.decision).toBe('recover');
    if (result.decision !== 'recover') throw new Error('expected guarded recovery');
    await expect(result.run()).rejects.toThrow('protected intent does not match the current runtime, policy and scope');
    expect(mocks.recover).not.toHaveBeenCalled();
  });

  test('allows a revoked pending intent only with fresh interactive approval', async () => {
    mocks.exec.mockResolvedValue(Buffer.alloc(0));
    const intent = { id: 'revoked-intent', root, previousPin: null, previousReceiptHash: null, revokedAt: 8,
      startedRevision: 9, approval: { source: 'interactive-user', operatorAssumption: ':workspace' }, scopeHash: 'scope-hash',
      pin: { version: '1.0.0', digest: 'digest', nodeExecutable: 'node.exe', generation: 'generation' }, steps: [{ path: '.codex/config.toml' }] };
    const record = { checkoutIntent: intent, revision: 9, enabled: true, revokedAt: 8, cleanupPending: [], checkoutReceipts: [{ root, verifiedRevision: 8 }], checkoutCleanup: [],
      scopes: [{ scopeHash: 'scope-hash', version: '1.0.0', digest: 'digest', setupPolicy: 'local-config-v1', nodeExecutable: 'node.exe' }],
      worktrees: [{ root, state: 'pending', version: '1.0.0', digest: 'digest' }] };
    mocks.readRecord.mockReturnValue({ record });
    mocks.observe.mockReturnValue({ plan: { ok: true }, before: { '.codex/config.toml': null } });
    mocks.verifyGeneration.mockReturnValue('published-generation');
    mocks.rebuildRecovery.mockReturnValue({ ok: true });
    mocks.recover.mockResolvedValue({ status: 'recovered' });
    const result = await prepareWindowsInstallFromHost(context, { home: root, packageRoot: root, knownTempRoots: [] });
    expect(result.decision).toBe('recover');
    if (result.decision !== 'recover') throw new Error('expected guarded recovery');
    await result.run();
    expect(mocks.recover).toHaveBeenCalled();
  });

  test('keeps changed pending state behind the guarded recovery callback', async () => {
    const record = { checkoutIntent: { id: 'old', root }, revision: 3 };
    mocks.readRecord.mockReturnValue({ record });
    const result = await prepareWindowsInstallFromHost(context, { home: root, packageRoot: root, knownTempRoots: [] });
    expect(result.decision).toBe('recover');
    mocks.readRecord.mockReturnValue({ record: { ...record, revision: 4 } });
    if (result.decision !== 'recover') throw new Error('expected guarded recovery');
    await expect(result.run()).rejects.toThrow('protected pending intent changed after preparation');
    expect(mocks.recover).not.toHaveBeenCalled();
  });

});
