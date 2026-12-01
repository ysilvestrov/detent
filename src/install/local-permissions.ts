import type { ProtectedCapability } from '../mcp/registration.js';
import { sha256, type RuntimeSnapshot } from '../runtime/contract.js';
import { checkoutWasRevoked, scopeHashFor, type ProjectBinding, type ProtectedRecord, type Scope } from '../runtime/project-record.js';
import { projectRegistrationPath, withProjectWriter } from '../runtime/project-writer.js';
import { verifyProtectedGeneration, withProtectedPackageLock, type ProtectedGenerationPlan } from '../runtime/store.js';
import { join } from 'node:path';
import {
  applyCheckoutJournal,
  verifyAndActivateCheckoutJournal,
  type CheckoutEdit,
  type LocalCheckoutTarget,
  type LocalCheckoutVerification,
} from './checkout-journal.js';
import {
  buildPermissionProposal,
  matchesPermissionProposal,
  type PermissionProposalInput,
  type PermissionProposalOptions,
} from './permission-proposal.js';
import type { ServerPin } from './codex-config.js';

export type LocalPermissionTransactionInput = {
  dataRoot: string;
  snapshot: RuntimeSnapshot;
  proposal: PermissionProposalInput;
};

export type PermissionConsentRequest = Readonly<{ bytes: Buffer; sha256: string }>;
export type LocalPermissionPackage = Readonly<{ generation: string; reused: boolean }>;

export type LocalPermissionRecheckContext = Readonly<{
  record: ProtectedRecord | null;
  proposalHash: string;
  published: Readonly<{ generation: string; directory: string }>;
}>;

export type LocalPermissionRecheck =
  | { status: 'fresh'; proposal: PermissionProposalInput; decision?: 'needs-fresh' | 'restoration' | 'reuse' }
  | { status: 'stale'; reason: string };

export type LocalPermissionMode = 'fresh' | 'reuse';

export type LocalPermissionVerificationRequest = Readonly<{
  target: LocalCheckoutTarget;
  binding: ProjectBinding;
  capability: ProtectedCapability;
  scope: Scope;
  pin: ServerPin;
  generationDirectory: string;
  proposalHash: string;
}>;

export interface LocalPermissionTransactionDeps {
  /** Presents the exact captured proposal in the current terminal. Any value except true is refusal. */
  authorize(request: PermissionConsentRequest): Promise<boolean>;
  /** Creates or verifies the canonical protected root. This is called only after direct consent. */
  prepareDataRoot(dataRoot: string): void | Promise<void>;
  /** Re-reads every proposal dependency while the project writer lease is held. */
  rebuildUnderProjectLock(context: LocalPermissionRecheckContext): Promise<LocalPermissionRecheck>;
  /** Performs the caller's real local Git/index/ignore/path/runtime/config checks for this captured target. */
  verifyLocal(request: LocalPermissionVerificationRequest): Promise<LocalCheckoutVerification>;
}

export type LocalPermissionTransactionResult =
  | { status: 'refused'; proposalHash: string }
  | { status: 'busy'; lock: 'package' | 'project'; proposalHash: string; package?: LocalPermissionPackage }
  | { status: 'stale'; reason: string; proposalHash: string; package: LocalPermissionPackage }
  | { status: 'needs-action'; kind: 'pending-resumption' | 'active-reuse'; reason: string; proposalHash: string; package: LocalPermissionPackage; record: ProtectedRecord }
  | { status: 'pending'; reason: string; configMayHaveChanged: boolean; proposalHash: string; package: LocalPermissionPackage; record: ProtectedRecord }
  | { status: 'active'; proposalHash: string; package: LocalPermissionPackage; record: ProtectedRecord };

const consent = { source: 'interactive-user', operatorAssumption: ':workspace' } as const;

function copyBinding(value: ProjectBinding): ProjectBinding {
  return {
    mainRoot: value.mainRoot,
    gitCommonDir: value.gitCommonDir,
    gitCommonIdentity: { dev: value.gitCommonIdentity.dev, ino: value.gitCommonIdentity.ino },
    gitExecutable: value.gitExecutable,
  };
}

function copyCapability(value: ProtectedCapability): ProtectedCapability {
  return {
    version: value.version,
    digest: value.digest,
    reviewers: value.reviewers.map(({ provider, id, executable, model }) => ({ provider, id, executable, model })),
  };
}

function copyScope(value: Scope): Scope {
  return { consumerScope: value.consumerScope, setupPolicy: value.setupPolicy, nodeExecutable: value.nodeExecutable };
}

function copyGenerationPlan(value: ProtectedGenerationPlan): ProtectedGenerationPlan {
  return { kind: value.kind, previousGeneration: value.previousGeneration, generation: value.generation };
}

function copyPin(value: ServerPin): ServerPin {
  return { node: value.node, entrypoint: value.entrypoint, registration: value.registration };
}

function copyOptions(value: PermissionProposalOptions): PermissionProposalOptions {
  return { targets: [...value.targets], hosts: [...value.hosts], superpowers: value.superpowers };
}

function copyEdits(value: readonly CheckoutEdit[]): CheckoutEdit[] {
  return value.map(edit => {
    if (edit.after !== null && !Buffer.isBuffer(edit.after)) throw new TypeError(`checkout edit ${edit.path} payload must be a Buffer`);
    return ({
    subject: edit.subject,
    path: edit.path,
    beforeHash: edit.beforeHash,
    after: edit.after === null ? null : Buffer.from(edit.after),
    });
  });
}

function copyProposalInput(value: PermissionProposalInput): PermissionProposalInput {
  return {
    binding: copyBinding(value.binding),
    root: value.root,
    expectedRevision: value.expectedRevision,
    capability: copyCapability(value.capability),
    scope: copyScope(value.scope),
    generationPlan: copyGenerationPlan(value.generationPlan),
    pin: copyPin(value.pin),
    ownedBlockHashes: {
      agents: value.ownedBlockHashes.agents,
      claude: value.ownedBlockHashes.claude,
      configIgnore: value.ownedBlockHashes.configIgnore,
      codexConfig: value.ownedBlockHashes.codexConfig,
    },
    edits: copyEdits(value.edits),
    observed: value.observed.map(entry => ({ path: entry.path, sha256: entry.sha256 })),
    options: copyOptions(value.options),
  };
}

function copySnapshot(value: RuntimeSnapshot): RuntimeSnapshot {
  return {
    contract: { version: value.contract.version, digest: value.contract.digest, files: { ...value.contract.files } },
    contents: Object.fromEntries(Object.entries(value.contents).map(([path, bytes]) => [path, Buffer.from(bytes)])),
  };
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function freshPinMismatch(proposal: PermissionProposalInput, generationDirectory: string, dataRoot: string): boolean {
  return proposal.pin.node !== proposal.scope.nodeExecutable
    || proposal.pin.entrypoint !== join(generationDirectory, 'dist', 'cli.js')
    || proposal.pin.registration !== projectRegistrationPath(dataRoot, proposal.binding);
}

function verificationRequest(target: LocalCheckoutTarget, proposal: PermissionProposalInput,
  generationDirectory: string, proposalHash: string): LocalPermissionVerificationRequest {
  return {
    target: Object.freeze({ ...target }),
    binding: copyBinding(proposal.binding),
    capability: copyCapability(proposal.capability),
    scope: copyScope(proposal.scope),
    pin: copyPin(proposal.pin),
    generationDirectory,
    proposalHash,
  };
}

function exactActive(record: ProtectedRecord | null, proposal: PermissionProposalInput): boolean {
  if (record === null || !record.enabled) return false;
  const tree = record.worktrees.find(item => item.root === proposal.root && item.state === 'active'
    && item.version === proposal.capability.version && item.digest === proposal.capability.digest);
  if (!tree) return false;
  const scopeHash = scopeHashFor(proposal.binding, proposal.capability, proposal.scope);
  if (checkoutWasRevoked(record, proposal.root)) return false;
  const activeScope = record.scopes.find(item => item.version === proposal.capability.version && item.digest === proposal.capability.digest
    && item.scopeHash === scopeHash && item.setupPolicy === proposal.scope.setupPolicy && item.nodeExecutable === proposal.scope.nodeExecutable);
  const receipt = record.checkoutReceipts.find(item => item.root === proposal.root);
  return activeScope !== undefined && receipt !== undefined && receipt.pin.version === proposal.capability.version
    && receipt.pin.digest === proposal.capability.digest && receipt.pin.generation === proposal.generationPlan.generation
    && receipt.pin.nodeExecutable === proposal.pin.node && receipt.scopeHash === scopeHash
    && receipt.verificationKind === 'local-file';
}

function exactCurrentScope(record: ProtectedRecord | null, proposal: PermissionProposalInput): boolean {
  if (!record?.enabled || checkoutWasRevoked(record, proposal.root)) return false;
  const wanted = scopeHashFor(proposal.binding, proposal.capability, proposal.scope);
  return record.scopes.some(item => item.version === proposal.capability.version && item.digest === proposal.capability.digest
    && item.scopeHash === wanted && item.setupPolicy === 'local-config-v1'
    && item.nodeExecutable === proposal.scope.nodeExecutable);
}

function unchangedEdits(proposal: PermissionProposalInput): boolean {
  return proposal.edits.every(edit => edit.after !== null && edit.beforeHash !== null
    && edit.beforeHash === sha256(edit.after));
}

/**
 * Coordinates a proposal already assembled by a trusted installer caller. It
 * does not discover paths, infer terminal consent, or replace local proof.
 */
export async function runLocalPermissionTransaction(input: LocalPermissionTransactionInput,
  deps: LocalPermissionTransactionDeps, mode: LocalPermissionMode = 'fresh'): Promise<LocalPermissionTransactionResult> {
  const dataRoot = input.dataRoot;
  const snapshot = copySnapshot(input.snapshot);
  const capturedInput = copyProposalInput(input.proposal);
  if (snapshot.contract.version !== capturedInput.capability.version
    || snapshot.contract.digest !== capturedInput.capability.digest) {
    throw new Error('local permission runtime snapshot differs from the proposed capability');
  }
  const captured = buildPermissionProposal(capturedInput);
  if (mode === 'reuse') {
    const plan = capturedInput.generationPlan;
    if (plan.kind !== 'reuse' || plan.previousGeneration === null || plan.generation !== plan.previousGeneration) {
      return { status: 'refused', proposalHash: captured.sha256 };
    }
  } else {
    const approved = await deps.authorize(Object.freeze({ bytes: Buffer.from(captured.bytes), sha256: captured.sha256 }));
    if (approved !== true) return { status: 'refused', proposalHash: captured.sha256 };
  }

  await deps.prepareDataRoot(dataRoot);
  const packageLock = await withProtectedPackageLock(dataRoot,
    store => store.publishPlanned(snapshot, capturedInput.generationPlan));
  if (packageLock.status === 'busy') {
    return { status: 'busy', lock: 'package', proposalHash: captured.sha256 };
  }
  const published: LocalPermissionPackage = {
    generation: packageLock.value.generation,
    reused: packageLock.value.reused,
  };
  if (published.generation !== capturedInput.generationPlan.generation) {
    throw new Error('published protected generation differs from the approved proposal');
  }

  const projectLock = await withProjectWriter(dataRoot, capturedInput.binding, async writer => {
    let record: ProtectedRecord | null;
    let generationDirectory: string;
    let freshInput: PermissionProposalInput;
    try {
      writer.assertCurrent(capturedInput.expectedRevision);
      record = writer.read();
      generationDirectory = verifyProtectedGeneration(dataRoot, capturedInput.capability, published.generation);
      if (freshPinMismatch(capturedInput, generationDirectory, dataRoot)) {
        return { status: 'stale', reason: 'approved package pin does not match the published generation', proposalHash: captured.sha256, package: published } as const;
      }
      const rebuilt = await deps.rebuildUnderProjectLock(Object.freeze({
        record: record === null ? null : structuredClone(record),
        proposalHash: captured.sha256,
        published: Object.freeze({ generation: published.generation, directory: generationDirectory }),
      }));
      if (rebuilt.status === 'stale') {
        return { status: 'stale', reason: rebuilt.reason, proposalHash: captured.sha256, package: published } as const;
      }
      freshInput = copyProposalInput(rebuilt.proposal);
      const fresh = buildPermissionProposal(freshInput);
      if (!matchesPermissionProposal(captured.bytes, captured.sha256, fresh)) {
        return {
          status: 'stale', reason: 'fresh checkout proposal differs from the approved proposal',
          proposalHash: captured.sha256, package: published,
        } as const;
      }
      if (mode === 'reuse' && rebuilt.decision !== 'reuse') {
        return { status: 'stale', reason: 'fresh planner did not confirm current-scope reuse', proposalHash: captured.sha256, package: published } as const;
      }
    } catch (error) {
      return { status: 'stale', reason: reason(error), proposalHash: captured.sha256, package: published } as const;
    }

    if (record?.checkoutIntent !== null && record?.checkoutIntent !== undefined) {
      return {
        status: 'needs-action', kind: 'pending-resumption', reason: 'pending checkout transaction requires the resumption path',
        proposalHash: captured.sha256, package: published, record,
      } as const;
    }
    if (mode === 'reuse') {
      if (published.reused !== true || !exactCurrentScope(record, freshInput)) {
        return { status: 'stale', reason: 'current protected scope cannot authorize checkout reuse', proposalHash: captured.sha256, package: published } as const;
      }
      if (exactActive(record, freshInput)) {
        const receipt = record!.checkoutReceipts.find(item => item.root === freshInput.root)!;
        const configHash = freshInput.observed.find(item => item.path === '.codex/config.toml')?.sha256;
        if (!unchangedEdits(freshInput) || configHash === undefined || configHash === null) {
          return { status: 'stale', reason: 'active checkout is not an unchanged exact proposal', proposalHash: captured.sha256, package: published } as const;
        }
        const target: LocalCheckoutTarget = { phase: 'after-config', root: freshInput.root,
          transactionId: receipt.transactionId, configHash };
        try {
          const verified = await deps.verifyLocal(verificationRequest(target, freshInput, generationDirectory, captured.sha256));
          if (verified.kind !== 'local-file' || verified.root !== target.root || verified.transactionId !== target.transactionId
            || verified.configHash !== target.configHash) {
            return { status: 'stale', reason: 'local active-checkout verification did not match its receipt', proposalHash: captured.sha256, package: published } as const;
          }
          writer.assertCurrent(freshInput.expectedRevision);
          const currentRecord = writer.read();
          const finalRecheck = await deps.rebuildUnderProjectLock(Object.freeze({
            record: currentRecord === null ? null : structuredClone(currentRecord),
            proposalHash: captured.sha256,
            published: Object.freeze({ generation: published.generation, directory: generationDirectory }),
          }));
          if (finalRecheck.status !== 'fresh' || finalRecheck.decision !== 'reuse'
            || !matchesPermissionProposal(captured.bytes, captured.sha256, buildPermissionProposal(copyProposalInput(finalRecheck.proposal)))) {
            return { status: 'stale', reason: finalRecheck.status === 'stale' ? finalRecheck.reason
              : 'checkout proposal drifted during active local verification', proposalHash: captured.sha256, package: published } as const;
          }
          writer.assertCurrent(freshInput.expectedRevision);
          const unchanged = writer.activate(freshInput.expectedRevision as number, freshInput.root);
          if (unchanged.revision !== freshInput.expectedRevision) throw new Error('read-only active verification changed protected revision');
          return { status: 'active', proposalHash: captured.sha256, package: published, record: unchanged } as const;
        } catch (error) {
          return { status: 'stale', reason: reason(error), proposalHash: captured.sha256, package: published } as const;
        }
      }
      if (record?.checkoutReceipts.some(item => item.root === freshInput.root)
        || record?.worktrees.some(item => item.root === freshInput.root)) {
        return { status: 'stale', reason: 'existing non-active checkout cannot use linked-checkout reuse', proposalHash: captured.sha256, package: published } as const;
      }
    }
    if (exactActive(record, freshInput)) {
      return {
        status: 'needs-action', kind: 'active-reuse', reason: 'active checkout requires the reusable-scope verification path',
        proposalHash: captured.sha256, package: published, record: record as ProtectedRecord,
      } as const;
    }

    const edits = freshInput.edits;
    const checkout = {
      generation: freshInput.generationPlan.generation,
      steps: buildPermissionProposal(freshInput).steps,
      ownedBlockHashes: freshInput.ownedBlockHashes,
    };
    let prepared: ProtectedRecord;
    try {
      prepared = writer.prepare(freshInput.expectedRevision, freshInput.root, freshInput.capability,
        freshInput.scope, mode === 'reuse' ? undefined : consent, checkout);
    } catch (error) {
      return { status: 'stale', reason: reason(error), proposalHash: captured.sha256, package: published } as const;
    }

    let configMayHaveChanged = false;
    try {
      const applied = await applyCheckoutJournal(writer, prepared.revision, freshInput.root, edits, async target => {
        const verified = await deps.verifyLocal(verificationRequest(target, freshInput, generationDirectory, captured.sha256));
        configMayHaveChanged = true;
        return verified;
      });
      const active = await verifyAndActivateCheckoutJournal(writer, applied.revision, freshInput.root, edits,
        target => deps.verifyLocal(verificationRequest(target, freshInput, generationDirectory, captured.sha256)));
      return { status: 'active', proposalHash: captured.sha256, package: published, record: active } as const;
    } catch (error) {
      const pending = writer.read();
      if (pending === null) throw error;
      return {
        status: 'pending', reason: reason(error), configMayHaveChanged,
        proposalHash: captured.sha256, package: published, record: pending,
      } as const;
    }
  });

  if (projectLock.status === 'busy') {
    return { status: 'busy', lock: 'project', proposalHash: captured.sha256, package: published };
  }
  return projectLock.value;
}
