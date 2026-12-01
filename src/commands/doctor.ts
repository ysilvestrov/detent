import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { checkedNativePath } from '../mcp/git-metadata.js';
import type { ProtectedCapability } from '../mcp/registration.js';
import type { InstallHost } from '../install/args.js';
import { readProtectedProjectRecord, type ReadOnlyProtectedRecord } from '../install/local-project-state.js';
import type { LocalPermissionVerificationRequest } from '../install/local-permissions.js';
import { verifyLocalPermissionTarget } from '../install/local-verification.js';
import { planLocalCodexConfig } from '../install/codex-config.js';
import { CURRENT_SETUP_POLICY, type ProjectBinding, type ProtectedRecord, type Scope } from '../runtime/project-record.js';
import { sha256 } from '../runtime/contract.js';
import { projectRegistrationPath } from '../runtime/project-writer.js';

export type DoctorDeliveryCheck = Readonly<{ filesInstalled: boolean; reasons: readonly string[] }>;
export type DoctorStaticSupportInput = Readonly<{
  dataRoot: string;
  binding: ProjectBinding;
  root: string;
  capability: ProtectedCapability;
  scope: Scope;
  pin: LocalPermissionVerificationRequest['pin'];
  generationDirectory: string;
}>;
export type DoctorStaticSupportCheck = Readonly<{ supported: boolean; reason?: string }>;
export type DoctorLocalPermissionsInput = Readonly<{
  dataRoot: string;
  binding: ProjectBinding;
  root: string;
  selectedHosts: readonly InstallHost[];
  checkDelivery(root: string): Promise<DoctorDeliveryCheck>;
  checkStaticSupport(input: DoctorStaticSupportInput): Promise<DoctorStaticSupportCheck>;
}>;

export type DoctorReport = Readonly<{
  schemaVersion: 1;
  status: 'ready-local' | 'needs-action';
  filesInstalled: boolean;
  runtimeVerified: boolean;
  setupPolicy: string | null;
  localConfigurationVerified: boolean;
  configurationVerified: false;
  nativeProtectionVerified: false;
  permissionSetupComplete: false;
  selectedHosts: readonly InstallHost[];
  liveReviewVerified: false;
  needsAction: readonly string[];
}>;

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
function reason(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function localConfigBytes(root: string): Buffer | null {
  checkedNativePath(root, 'checkout root');
  const path = join(root, '.codex', 'config.toml');
  let before;
  try { before = lstatSync(path, { bigint: true }); }
  catch (error) { if (missing(error)) return null; throw error; }
  if (!before.isFile() || before.nlink !== 1n || realpathSync.native(path) !== path) throw new Error('local Codex config is not a canonical single-link file');
  const bytes = readFileSync(path);
  const after = lstatSync(path, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || !bytes.equals(readFileSync(path))) {
    throw new Error('local Codex config changed during doctor read');
  }
  return bytes;
}

function report(input: DoctorLocalPermissionsInput, values: {
  filesInstalled: boolean; runtimeVerified: boolean; setupPolicy: string | null;
  localConfigurationVerified: boolean; needsAction: string[];
}): DoctorReport {
  return {
    schemaVersion: 1,
    status: values.filesInstalled && values.runtimeVerified && values.localConfigurationVerified ? 'ready-local' : 'needs-action',
    filesInstalled: values.filesInstalled,
    runtimeVerified: values.runtimeVerified,
    setupPolicy: values.setupPolicy,
    localConfigurationVerified: values.localConfigurationVerified,
    // This command has no independent native, profile, or live-session evidence.
    configurationVerified: false,
    nativeProtectionVerified: false,
    permissionSetupComplete: false,
    selectedHosts: [...input.selectedHosts],
    liveReviewVerified: false,
    needsAction: values.needsAction,
  };
}

/** Read-only local readiness check. It never acquires the project writer lock or writes files. */
export async function doctorLocalPermissions(input: DoctorLocalPermissionsInput): Promise<DoctorReport> {
  const needsAction: string[] = [];
  let filesInstalled = false;
  try {
    const delivery = await input.checkDelivery(input.root);
    filesInstalled = delivery.filesInstalled;
    needsAction.push(...delivery.reasons);
    if (!filesInstalled && delivery.reasons.length === 0) needsAction.push('installed files do not match the current Detent package');
  } catch (error) {
    needsAction.push(`installed file check failed: ${reason(error)}`);
  }

  let protectedSnapshot: ReadOnlyProtectedRecord | null;
  try { protectedSnapshot = readProtectedProjectRecord(input.dataRoot, input.binding); }
  catch (error) {
    needsAction.push(`protected project registration needs repair: ${reason(error)}`);
    return report(input, { filesInstalled, runtimeVerified: false, setupPolicy: null,
      localConfigurationVerified: false, needsAction });
  }
  if (protectedSnapshot === null) {
    needsAction.push('no protected project registration is present');
    return report(input, { filesInstalled, runtimeVerified: false, setupPolicy: null,
      localConfigurationVerified: false, needsAction });
  }
  const record = protectedSnapshot.record;

  const receipt = record.checkoutReceipts.find(item => item.root === input.root);
  const worktree = record.worktrees.find(item => item.root === input.root);
  const scope = receipt && record.scopes.find(item => item.scopeHash === receipt.scopeHash
    && item.version === receipt.pin.version && item.digest === receipt.pin.digest);
  const setupPolicy = scope?.setupPolicy ?? null;
  if (!record.enabled) needsAction.push('protected project registration is disabled or revoked');
  if (!worktree || worktree.state !== 'active') needsAction.push('checkout has no active protected worktree registration');
  if (record.cleanupPending.includes(input.root) || record.checkoutCleanup.some(item => item.root === input.root)) {
    needsAction.push('checkout cleanup is pending');
  }
  if (record.checkoutIntent?.root === input.root) needsAction.push('checkout transaction is pending');
  if (!receipt || receipt.verificationKind !== 'local-file') needsAction.push('checkout has no verified local-file receipt');
  if (!scope || scope.setupPolicy !== CURRENT_SETUP_POLICY) needsAction.push('checkout has no current local-config-v1 scope');
  if (!record.enabled || !worktree || worktree.state !== 'active' || !receipt || !scope
    || receipt.verificationKind !== 'local-file' || scope.setupPolicy !== CURRENT_SETUP_POLICY
    || record.cleanupPending.includes(input.root) || record.checkoutCleanup.some(item => item.root === input.root)
    || record.checkoutIntent?.root === input.root) {
    return report(input, { filesInstalled, runtimeVerified: false, setupPolicy,
      localConfigurationVerified: false, needsAction });
  }

  const capability = record.capabilities.find(item => item.version === receipt.pin.version && item.digest === receipt.pin.digest);
  if (!capability || receipt.pin.nodeExecutable !== scope.nodeExecutable) {
    needsAction.push('receipt capability or Node pin differs from its current protected scope');
    return report(input, { filesInstalled, runtimeVerified: false, setupPolicy,
      localConfigurationVerified: false, needsAction });
  }

  const generationDirectory = join(input.dataRoot, 'packages', receipt.pin.version, receipt.pin.digest, receipt.pin.generation);
  const pin = { node: receipt.pin.nodeExecutable, entrypoint: join(generationDirectory, 'dist', 'cli.js'),
    registration: projectRegistrationPath(input.dataRoot, input.binding) };
  let supportVerified = false;
  try {
    const support = await input.checkStaticSupport({ dataRoot: input.dataRoot, binding: input.binding, root: input.root,
      capability, scope, pin, generationDirectory });
    supportVerified = support.supported;
    if (!support.supported) needsAction.push(support.reason ?? 'current static path support check failed');
  } catch (error) {
    needsAction.push(`static path support check failed: ${reason(error)}`);
  }

  let localVerified = false;
  try {
    const configBytes = localConfigBytes(input.root);
    if (configBytes === null) throw new Error('project Codex config is missing');
    const configHash = sha256(configBytes);
    const exactConfig = planLocalCodexConfig({ mode: 'setup', current: configBytes, pin,
      ownedBlockHash: receipt.ownedBlockHashes.codexConfig, tracked: false,
      history: { verifiedRevision: receipt.verifiedRevision, revokedAt: record.revokedAt } });
    if ('reason' in exactConfig || exactConfig.kind !== 'unchanged' || exactConfig.after === null
      || !exactConfig.after.equals(configBytes)) {
      throw new Error('project config does not match the exact owned active approval: '
        + ('reason' in exactConfig ? exactConfig.reason : 'current bytes require changes'));
    }
    const request: LocalPermissionVerificationRequest = {
      target: { phase: 'after-config', root: input.root, transactionId: receipt.transactionId, configHash },
      binding: input.binding, capability, scope, pin, generationDirectory,
      // Correlation only; the local verifier does not treat this as user approval.
      proposalHash: sha256(JSON.stringify([record.revision, receipt.transactionId, configHash])),
    };
    const verified = await verifyLocalPermissionTarget(request, { dataRoot: input.dataRoot, generation: receipt.pin.generation });
    localVerified = verified.kind === 'local-file' && verified.root === input.root
      && verified.transactionId === receipt.transactionId && verified.configHash === configHash;
    if (!localVerified) needsAction.push('local verification did not match the protected checkout receipt');
    const configAfter = localConfigBytes(input.root);
    if (configAfter === null || sha256(configAfter) !== configHash) {
      localVerified = false;
      needsAction.push('local Codex config changed during doctor verification');
    }
    const protectedAfter = readProtectedProjectRecord(input.dataRoot, input.binding);
    if (protectedAfter === null || !protectedAfter.bytes.equals(protectedSnapshot.bytes)) {
      localVerified = false;
      needsAction.push('protected project registration changed during doctor verification');
    }
  } catch (error) {
    needsAction.push(`fresh local config and binding verification failed: ${reason(error)}`);
  }

  const runtimeVerified = supportVerified && localVerified;
  if (!runtimeVerified && !needsAction.some(item => /runtime|support|local config|local verification|binding/i.test(item))) {
    needsAction.push('protected runtime or static path support could not be verified');
  }
  if (!localVerified && !needsAction.some(item => /local config|local verification|config|binding/i.test(item))) {
    needsAction.push('local project configuration could not be verified');
  }
  return report(input, { filesInstalled, runtimeVerified, setupPolicy,
    localConfigurationVerified: localVerified, needsAction });
}
