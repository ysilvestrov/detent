import type { InstallPermissionContext } from '../commands/install.js';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import type { ProtectedCapability } from '../mcp/registration.js';
import { projectIdFor, type ProjectBinding, type ProtectedRecord, type Scope } from '../runtime/project-record.js';
import { planProtectedGeneration, type ProtectedGenerationPlan } from '../runtime/store.js';
import type { RuntimeSnapshot } from '../runtime/contract.js';
import { planLocalPermissionProposal } from './local-permission-plan.js';
import type { LocalPermissionTransactionDeps, LocalPermissionTransactionInput, LocalPermissionVerificationRequest } from './local-permissions.js';
import type { LocalCheckoutVerification } from './checkout-journal.js';
import type { ServerPin } from './codex-config.js';
import type { LocalPermissionPlanSuccess } from './local-permission-plan.js';
import { verifyLocalPermissionTarget } from './local-verification.js';

type BeforeImages = Readonly<Record<string, Buffer | null>>;
type SuccessfulPlan = Extract<InstallPermissionContext['plan'], { ok: true }>;

export class PermissionPlanningConflict extends Error {
  constructor(reason: string) { super(reason); this.name = 'PermissionPlanningConflict'; }
}

export type LocalPermissionRefreshContext = Readonly<{
  context: InstallPermissionContext;
  record: ProtectedRecord | null;
  published?: Readonly<{ generation: string; directory: string }>;
}>;

export type LocalPermissionRefresh = Readonly<{
  plan: SuccessfulPlan;
  before: BeforeImages;
  tracked: boolean;
}>;

export type LocalPermissionSupportContext = Readonly<{
  context: InstallPermissionContext;
  proposal: LocalPermissionPlanSuccess;
  generationPlan: ProtectedGenerationPlan;
  pin: ServerPin;
  phase: 'before' | 'after';
}>;

/** Narrow internal inputs supplied by a trusted install coordinator. */
export type LocalPermissionAssemblyEnvironment = Readonly<{
  root: string;
  binding: ProjectBinding;
  tracked: boolean;
  dataRoot: string;
  capability: ProtectedCapability;
  scope: Scope;
  snapshot: RuntimeSnapshot;
  readRecord: () => ProtectedRecord | null;
  refresh: (request: LocalPermissionRefreshContext) => Promise<LocalPermissionRefresh>;
  support: (request: LocalPermissionSupportContext) => void | Promise<void>;
  verifyLocal?: (request: LocalPermissionVerificationRequest & { target: LocalPermissionVerificationRequest['target'] }) => Promise<LocalCheckoutVerification>;
  prepareDataRoot: LocalPermissionTransactionDeps['prepareDataRoot'];
}>;

export type AssembledLocalPermission = Readonly<{
  input: LocalPermissionTransactionInput;
  deps: Omit<LocalPermissionTransactionDeps, 'authorize'>;
  decision?: 'fresh' | 'reuse';
}>;

export function deriveLocalPermissionPin(dataRoot: string, binding: ProjectBinding, capability: ProtectedCapability, scope: Scope,
  generationPlan: ProtectedGenerationPlan): ServerPin {
  const generation = generationPlan.generation;
  const generationDirectory = join(dataRoot, 'packages', capability.version, capability.digest, generation);
  return { node: scope.nodeExecutable,
    entrypoint: join(generationDirectory, 'dist', 'cli.js'),
    registration: join(dataRoot, 'projects', projectIdFor(binding), 'registration.json') };
}

function checkedPlan(planned: ReturnType<typeof planLocalPermissionProposal>): LocalPermissionPlanSuccess {
  if (!planned.ok) {
    if (planned.kind === 'conflict') throw new PermissionPlanningConflict(planned.reason);
    throw new Error(planned.reason);
  }
  return planned;
}

export function createLocalPermissionPreparer(environment: LocalPermissionAssemblyEnvironment) {
  return async function prepare(context: InstallPermissionContext): Promise<AssembledLocalPermission> {
    const contextRoot = context.hosts.includes('codex-cli') ? realpathSync.native(context.root) : context.root;
    if (contextRoot !== environment.root) throw new Error('permission assembly root differs from the checked root');
    const snapshot = environment.snapshot;
    if (snapshot.contract.version !== environment.capability.version || snapshot.contract.digest !== environment.capability.digest) {
      throw new Error('installed package snapshot differs from the checked capability');
    }
    const authorizedHint = context.generationHint ?? context.applyProposal?.generationHint;
    let generationPlan = planProtectedGeneration(environment.dataRoot, snapshot.contract);
    if (authorizedHint !== undefined) {
      if (generationPlan.kind === 'publish') generationPlan = { ...generationPlan, generation: authorizedHint };
      else if (generationPlan.generation !== authorizedHint) throw new Error('saved permission proposal does not match the healthy reuse generation');
    }

    const record = environment.readRecord();
    const refreshed = await environment.refresh({ context, record });
    const pin = deriveLocalPermissionPin(environment.dataRoot, environment.binding, environment.capability, environment.scope, generationPlan);
    const proposal = checkedPlan(planLocalPermissionProposal({ binding: environment.binding, root: environment.root,
      tracked: refreshed.tracked, capability: environment.capability, scope: environment.scope, generationPlan, pin,
      record, install: refreshed.plan, before: refreshed.before, options: {
        targets: context.opts.targets, hosts: context.hosts, superpowers: context.opts.superpowers ?? null,
      } }));
    await environment.support({ context, proposal, generationPlan, pin, phase: 'before' });

    const rebuild = async (recheck: Parameters<NonNullable<LocalPermissionTransactionDeps['rebuildUnderProjectLock']>>[0]) => {
      // Re-plan under the project lock to detect registry changes, but retain the
      // originally authorized generation descriptor in the rebuilt proposal.
      const current = planProtectedGeneration(environment.dataRoot, snapshot.contract);
      if (recheck.published !== undefined
        && (current.kind !== 'reuse' || current.generation !== recheck.published.generation
          || recheck.published.generation !== generationPlan.generation)) {
        return { status: 'stale' as const, reason: 'published protected runtime is not the authorized generation' };
      }
      if (recheck.published === undefined && generationPlan.kind === 'reuse'
        && (current.kind !== 'reuse' || current.generation !== generationPlan.generation)) {
        return { status: 'stale' as const, reason: 'protected runtime reuse generation changed' };
      }
      const next = await environment.refresh({ context, record: recheck.record, published: recheck.published });
      const rebuilt = checkedPlan(planLocalPermissionProposal({ binding: environment.binding, root: environment.root,
        tracked: next.tracked, capability: environment.capability, scope: environment.scope, generationPlan,
        pin: deriveLocalPermissionPin(environment.dataRoot, environment.binding, environment.capability, environment.scope, generationPlan),
        record: recheck.record, install: next.plan, before: next.before, options: {
          targets: context.opts.targets, hosts: context.hosts, superpowers: context.opts.superpowers ?? null,
        } }));
      return { status: 'fresh' as const, proposal: rebuilt.proposalInput, decision: rebuilt.decision === 'reuse' ? 'reuse' as const : undefined };
    };

    const verifyLocal = async (request: LocalPermissionVerificationRequest & { target: LocalPermissionVerificationRequest['target'] }) => {
      await environment.support({ context, proposal, generationPlan, pin, phase: request.target.phase === 'before-config' ? 'before' : 'after' });
      if (environment.verifyLocal !== undefined) return environment.verifyLocal(request);
      return verifyLocalPermissionTarget(request, { dataRoot: environment.dataRoot, generation: generationPlan.generation });
    };
    return { input: { dataRoot: environment.dataRoot, snapshot, proposal: proposal.proposalInput }, decision: proposal.decision === 'reuse' ? 'reuse' : 'fresh',
      deps: { prepareDataRoot: environment.prepareDataRoot, rebuildUnderProjectLock: rebuild, verifyLocal } };
  };
}

export const assembleLocalPermission = createLocalPermissionPreparer;
