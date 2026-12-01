import type { ProtectedCapability } from '../mcp/registration.js';
import type { ProjectBinding, ProtectedRecord, Scope } from '../runtime/project-record.js';
import type { ProtectedGenerationPlan } from '../runtime/store.js';
import type { ServerPin } from './codex-config.js';
import type { LocalCheckoutVerification, LocalCheckoutTarget } from './checkout-journal.js';
import { rebuildPendingPermissionProposal, type PendingPermissionRecoveryInput } from './local-permission-recovery-plan.js';
import { recoverPendingLocalPermissionTransaction, type LocalPermissionRecoveryResult, type LocalPermissionVerificationRequest } from './local-permissions.js';
import { verifyLocalPermissionTarget } from './local-verification.js';
import type { InstallPlan } from './plan.js';
import type { PermissionProposalOptions } from './permission-proposal.js';
import type { CheckoutReplayObservation } from './checkout-replay.js';

type Delivery = Extract<InstallPlan, { ok: true }>;
export type LocalPermissionRecoveryRefresh = Readonly<{
  delivery: Delivery;
  observed: readonly CheckoutReplayObservation[];
  currentConfig: Buffer | null;
  tracked: boolean;
}>;

export type LocalPermissionRecoverySupportContext = Readonly<{
  proposal: Readonly<PendingPermissionRecoveryInput>;
  phase: 'before-config' | 'after-config';
}>;

export type LocalPermissionRecoveryAssemblyEnvironment = Readonly<{
  dataRoot: string;
  root: string;
  binding: ProjectBinding;
  capability: ProtectedCapability;
  scope: Scope;
  pin: ServerPin;
  generationPlan: ProtectedGenerationPlan;
  intent: NonNullable<ProtectedRecord['checkoutIntent']>;
  expectedRevision: number;
  options: PermissionProposalOptions;
  refresh: (record: ProtectedRecord, published: Readonly<{ generation: string; directory: string }>) => Promise<LocalPermissionRecoveryRefresh>;
  support: (context: LocalPermissionRecoverySupportContext) => void | Promise<void>;
  verifyLocal?: (request: LocalPermissionVerificationRequest & { target: LocalCheckoutTarget }) => Promise<LocalCheckoutVerification>;
}>;

function prepareInput(environment: LocalPermissionRecoveryAssemblyEnvironment, refresh: LocalPermissionRecoveryRefresh,
  intent: NonNullable<ProtectedRecord['checkoutIntent']>, expectedRevision: number): PendingPermissionRecoveryInput {
  return { intent, observed: refresh.observed, delivery: refresh.delivery, currentConfig: refresh.currentConfig,
    tracked: refresh.tracked, binding: environment.binding, capability: environment.capability, scope: environment.scope,
    pin: environment.pin, generationPlan: environment.generationPlan, expectedRevision, options: environment.options };
}

export async function recoverAssembledPendingLocalPermission(
  environment: LocalPermissionRecoveryAssemblyEnvironment,
  record: ProtectedRecord,
  published: Readonly<{ generation: string; directory: string }>,
): Promise<LocalPermissionRecoveryResult> {
  if (record.checkoutIntent === null || record.checkoutIntent.root !== environment.root) {
    throw new Error('no matching pending checkout intent exists');
  }
  const first = await environment.refresh(record, published);
  const seed = rebuildPendingPermissionProposal(prepareInput(environment, first, record.checkoutIntent, record.revision));
  if (!seed.ok) throw new Error(seed.reason);
  const proposal = seed.proposalInput;
  const recovery = await recoverPendingLocalPermissionTransaction({ dataRoot: environment.dataRoot,
    proposal, observed: first.observed }, {
    rebuildUnderProjectLock: async context => {
      const current = context.record.checkoutIntent;
      if (!current || current.root !== environment.root) return { status: 'stale' as const, reason: 'pending checkout intent changed' };
      const fresh = await environment.refresh(context.record, context.published);
      const rebuilt = rebuildPendingPermissionProposal(prepareInput(environment, fresh, current, context.record.revision));
      if (!rebuilt.ok) return { status: 'stale' as const, reason: rebuilt.reason };
      return { status: 'fresh' as const, proposal: rebuilt.proposalInput, observed: fresh.observed };
    },
    verifyLocal: async request => {
      await environment.support({ proposal: prepareInput(environment, first, record.checkoutIntent!, record.revision), phase: request.target.phase });
      if (environment.verifyLocal !== undefined) return environment.verifyLocal(request);
      return verifyLocalPermissionTarget(request, { dataRoot: environment.dataRoot, generation: environment.generationPlan.generation });
    },
  });
  return recovery;
}
