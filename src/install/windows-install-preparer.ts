import type { InstallPermissionContext, InstallPermissionPreparation } from '../commands/install.js';
import { inspectCheckout } from './binding.js';
import { createLocalPermissionPreparer, deriveLocalPermissionPin, type LocalPermissionSupportContext, type LocalPermissionAssemblyEnvironment } from './local-permission-assembly.js';
import { checkWindowsWorkspaceSupport } from './windows-profile-support.js';
import { discoverWindowsRuntime } from './windows-runtime-discovery.js';
import type { ProtectedCapability } from '../mcp/registration.js';
import { checkoutWasRevoked, scopeHashFor, type Scope } from '../runtime/project-record.js';
import { snapshotPackage } from '../runtime/contract.js';
import { join, dirname } from 'node:path';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { locateLocalProjectState, readProtectedProjectRecord } from './local-project-state.js';
import { canonicalGitPath, canonicalWorktreeList, commonMetadataIdentity } from '../mcp/git-metadata.js';
import { execGitFile } from '../mcp/git-process.js';
import { gitEnvironment } from '../mcp/registration.js';
import { verifyProtectedGeneration, type ProtectedGenerationPlan } from '../runtime/store.js';
import { recoverAssembledPendingLocalPermission, type LocalPermissionRecoveryAssemblyEnvironment } from './local-permission-recovery-assembly.js';
import { rebuildPendingPermissionProposal } from './local-permission-recovery-plan.js';
import { observeInstallCheckout } from '../commands/install.js';

export type WindowsInstallHostOptions = Readonly<{
  home: string;
  packageRoot: string;
  localAppDataRoot?: string;
  knownMainRoot?: string;
  knownGitRoots?: readonly string[];
  knownTempRoots: readonly string[];
  prepareDataRoot?: (dataRoot: string) => void | Promise<void>;
}>;

/** Production read-only factory. The returned transaction deps only create protected
 * storage after its caller accepts the exact consent request. */
export async function prepareWindowsInstallFromHost(context: InstallPermissionContext,
  options: WindowsInstallHostOptions): Promise<InstallPermissionPreparation> {
  const runtime = snapshotPackage(options.packageRoot);
  const nativeRoot = realpathSync.native(context.root);
  const discovery = discoverWindowsRuntime({ platform: process.platform, env: process.env, execPath: process.execPath,
    path: process.env.PATH, home: options.home, checkoutRoots: [nativeRoot], gitRoots: options.knownGitRoots ?? [],
    tempRoots: options.knownTempRoots });
  if (discovery.kind !== 'candidate') throw new Error(discovery.reason);
  const located = locateLocalProjectState(nativeRoot);
  if (located.status === 'unsafe' || located.status === 'ambiguous') throw new Error(located.reason);
  const knownMainRoot = located.status === 'found' ? located.binding.mainRoot : options.knownMainRoot;
  const checked = await inspectCheckout(nativeRoot, discovery.paths.gitExecutable, knownMainRoot);
  const binding = checked.binding;
  const git = (cwd: string, args: string[]) => execGitFile(binding.gitExecutable,
    ['-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false', ...args],
    { cwd, env: gitEnvironment(), maxBuffer: 1024 * 1024, timeout: 5000 });
  let checkoutRoots: readonly string[] = [];
  const refreshBinding = async () => {
    const current = await inspectCheckout(realpathSync.native(context.root), binding.gitExecutable, binding.mainRoot);
    if (current.root !== checked.root || current.binding.mainRoot !== binding.mainRoot
      || current.binding.gitCommonDir !== binding.gitCommonDir || current.binding.gitExecutable !== binding.gitExecutable
      || current.binding.gitCommonIdentity.dev !== binding.gitCommonIdentity.dev
      || current.binding.gitCommonIdentity.ino !== binding.gitCommonIdentity.ino) {
      throw new Error('Git checkout binding changed during permission preparation');
    }
    if (await canonicalGitPath(git, checked.root, '--show-toplevel') !== checked.root
      || await canonicalGitPath(git, checked.root, '--git-common-dir') !== binding.gitCommonDir) {
      throw new Error('Git checkout binding changed during permission preparation');
    }
    const listed = await canonicalWorktreeList(git, checked.root);
    if (!listed.includes(checked.root)) throw new Error('current checkout is absent from the Git worktree inventory');
    const record = readRecord();
    checkoutRoots = [...new Set([binding.mainRoot, checked.root, ...listed, ...(record?.worktrees.map(tree => tree.root) ?? [])])];
    const tracked = (await git(checked.root, ['ls-files', '--cached', '-z', '--', ':(icase,literal).codex/config.toml'])).length > 0;
    const after = await commonMetadataIdentity(binding.gitCommonDir);
    if (after.dev !== binding.gitCommonIdentity.dev || after.ino !== binding.gitCommonIdentity.ino) {
      throw new Error('Git common directory identity changed during permission preparation');
    }
    return tracked;
  };
  const readRecord = () => {
    try { return readProtectedProjectRecord(discovery.paths.dataRoot, binding)?.record ?? null; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  };
  const capability: ProtectedCapability = { version: runtime.contract.version, digest: runtime.contract.digest,
    reviewers: [{ provider: 'anthropic', id: 'claude', executable: discovery.paths.reviewerExecutable, model: 'claude-haiku-5-5' }] };
  const scope: Scope = { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable: discovery.paths.nodeExecutable };
  const checkSupport = async ({ generationPlan, pin, phase }: Pick<LocalPermissionSupportContext, 'generationPlan' | 'pin' | 'phase'>) => {
      if (await refreshBinding()) throw new Error('.codex/config.toml is tracked; permission support is unavailable');
      const staticResult = checkWindowsWorkspaceSupport({ phase: phase === 'after' ? 'published' : 'planned', host: 'codex-cli',
        profileAssumption: 'workspace', knownManagedDeny: 'unknown', cwd: checked.root, mainRoot: binding.mainRoot,
        gitCommonDir: binding.gitCommonDir, binding, localAppDataRoot: options.localAppDataRoot ?? dirname(discovery.paths.dataRoot), dataRoot: discovery.paths.dataRoot,
        runtime: { version: runtime.contract.version, digest: runtime.contract.digest, generation: generationPlan.generation },
        generationDirectory: join(discovery.paths.dataRoot, 'packages', runtime.contract.version, runtime.contract.digest, generationPlan.generation), entrypoint: pin.entrypoint, registration: pin.registration,
        nodeExecutable: discovery.paths.nodeExecutable, gitExecutable: discovery.paths.gitExecutable,
        reviewerExecutable: discovery.paths.reviewerExecutable, codexExecutable: discovery.paths.codexExecutable,
        registeredCheckoutRoots: checkoutRoots, knownGitRoots: [...new Set([binding.gitCommonDir, ...(options.knownGitRoots ?? [])])], knownTempRoots: options.knownTempRoots });
      if (staticResult.kind !== 'candidate-verified') throw new Error(staticResult.reason);
  };
  const environment: LocalPermissionAssemblyEnvironment = {
    root: checked.root, binding, tracked: false, dataRoot: discovery.paths.dataRoot, capability, scope, snapshot: runtime,
    readRecord,
    refresh: async ({ context: nextContext }) => {
      const tracked = await refreshBinding();
      const observed = observeInstallCheckout(checked.root, options.home, { targets: nextContext.opts.targets, superpowers: nextContext.opts.superpowers });
      if (!observed.plan.ok) throw new Error('install delivery planning failed');
      return { plan: observed.plan, before: observed.before, tracked };
    },
    support: checkSupport,
    prepareDataRoot: options.prepareDataRoot ?? ((dataRoot: string) => {
      const parent = dirname(dataRoot);
      const parentStat = lstatSync(parent);
      if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || realpathSync.native(parent) !== parent) {
        throw new Error('local application data parent must be an existing canonical directory');
      }
      try { mkdirSync(dataRoot); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      const stat = lstatSync(dataRoot);
      if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync.native(dataRoot) !== dataRoot) {
        throw new Error('protected data root must be a canonical directory');
      }
    }),
  };
  const record = readRecord();
  if (record?.checkoutIntent) {
    const intent = record.checkoutIntent;
    return { decision: 'recover', run: async () => {
      const current = readRecord();
      if (!current || current.revision !== record.revision || current.checkoutIntent?.id !== intent.id) {
        throw new Error('pending checkout needs action: protected pending intent changed after preparation');
      }
      const refuse = (reason: string): never => { throw new Error(`pending checkout needs action: ${reason}`); };
      const scopeHash = scopeHashFor(binding, capability, scope);
      const savedScope = record.scopes.find(item => item.scopeHash === scopeHash
        && item.version === capability.version && item.digest === capability.digest);
      const freshDirectApproval = intent.approval?.source === 'interactive-user'
        && intent.startedRevision > (record.revokedAt ?? 0);
      const checkoutRevoked = checkoutWasRevoked(record, checked.root);
      if (intent.root !== checked.root) refuse('only the exact current checkout intent can be resumed');
      if (!record.enabled || record.cleanupPending.includes(checked.root) || (checkoutRevoked && !freshDirectApproval)
        || intent.scopeHash !== scopeHash || savedScope?.setupPolicy !== scope.setupPolicy
        || savedScope.nodeExecutable !== scope.nodeExecutable
        || intent.pin.version !== capability.version || intent.pin.digest !== capability.digest
        || intent.pin.nodeExecutable !== scope.nodeExecutable
        || !record.worktrees.some(tree => tree.root === checked.root && tree.state === 'pending'
          && tree.version === capability.version && tree.digest === capability.digest)) {
        refuse('protected intent does not match the current runtime, policy and scope');
      }
      const generationPlan: ProtectedGenerationPlan = { kind: 'reuse', generation: intent.pin.generation,
        previousGeneration: intent.pin.generation };
      const directory = verifyProtectedGeneration(discovery.paths.dataRoot, capability, intent.pin.generation);
      const pin = deriveLocalPermissionPin(discovery.paths.dataRoot, binding, capability, scope, generationPlan);
      const recoveryOptions = { targets: context.opts.targets, hosts: context.hosts, superpowers: context.opts.superpowers ?? null };
      const recoveryEnvironment: LocalPermissionRecoveryAssemblyEnvironment = {
        dataRoot: discovery.paths.dataRoot, root: checked.root, binding, capability, scope, pin, generationPlan,
        intent, expectedRevision: record.revision, options: recoveryOptions,
        refresh: async (current, published) => {
          if (current.checkoutIntent?.id !== intent.id || current.checkoutIntent.root !== checked.root
            || published.generation !== intent.pin.generation
            || published.directory !== verifyProtectedGeneration(discovery.paths.dataRoot, capability, intent.pin.generation)) {
            return refuse('saved intent or protected generation changed');
          }
          const tracked = await refreshBinding();
          const observed = observeInstallCheckout(checked.root, options.home, context.opts);
          if (!observed.plan.ok) return refuse('install delivery planning failed');
          for (const step of current.checkoutIntent.steps) {
            if (!Object.hasOwn(observed.before, step.path)) return refuse(`fresh checkout baseline omits ${step.path}`);
          }
          if (!Object.hasOwn(observed.before, '.codex/config.toml')) return refuse('fresh checkout baseline omits Codex config');
          return { delivery: observed.plan, tracked, currentConfig: observed.before['.codex/config.toml'] ?? null,
            observed: Object.entries(observed.before).map(([path, bytes]) => ({ path, bytes })) };
        },
        support: async () => checkSupport({ generationPlan, pin, phase: 'after' }),
      };
      const published = { generation: intent.pin.generation, directory };
      const fresh = await recoveryEnvironment.refresh(record, published);
      const seed = rebuildPendingPermissionProposal({ ...fresh, intent, record: current, binding, capability, scope, pin, generationPlan,
        expectedRevision: record.revision, options: recoveryOptions });
      if (!seed.ok) return refuse(seed.reason);
      await checkSupport({ generationPlan, pin, phase: 'after' });
      return recoverAssembledPendingLocalPermission(recoveryEnvironment, current, published);
    } };
  }
  const assembled = await createLocalPermissionPreparer(environment)(context);
  return assembled;
}
