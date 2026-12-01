import type { ProtectedCapability, } from '../mcp/registration.js';
import { sha256 } from '../runtime/contract.js';
import { checkoutReceiptHash, checkoutWasRevoked, type CheckoutIntent, type ProjectBinding, type ProtectedRecord, type Scope } from '../runtime/project-record.js';
import type { ProtectedGenerationPlan } from '../runtime/store.js';
import { planLocalCodexConfig, planLocalCodexConfigRestoration, planLocalCodexConfigFromArchive } from './codex-config.js';
import { planConfigIgnore } from './codex-config.js';
import type { CheckoutEdit } from './checkout-journal.js';
import { rebuildPendingCheckoutEdits, type CheckoutReplayObservation } from './checkout-replay.js';
import { buildPermissionProposal, type PermissionProposalInput, type PermissionProposalOptions } from './permission-proposal.js';
import type { InstallPlan } from './plan.js';

type Delivery = Extract<InstallPlan, { ok: true }>;
type Failure = { ok: false; kind: 'needs-action'; reason: string };
export type PendingPermissionRecoveryInput = Readonly<{
  intent: CheckoutIntent;
  /** Fresh protected history, supplied again under the project lock. */
  record?: ProtectedRecord;
  observed: readonly CheckoutReplayObservation[];
  delivery: Delivery;
  currentConfig: Buffer | null;
  tracked: boolean;
  binding: ProjectBinding;
  capability: ProtectedCapability;
  scope: Scope;
  pin: { node: string; entrypoint: string; registration: string };
  generationPlan: ProtectedGenerationPlan;
  expectedRevision: number;
  options: PermissionProposalOptions;
}>;

export type PendingPermissionRecoveryPlan =
  | (Readonly<{ ok: true; proposalInput: PermissionProposalInput; edits: readonly CheckoutEdit[] }> & {})
  | Failure;

const fail = (reason: string): Failure => ({ ok: false, kind: 'needs-action', reason });
const hash = (bytes: Buffer | null): string | null => bytes === null ? null : sha256(bytes);

/** Rebuilds an interrupted checkout from its exact protected history without changing its durable intent. */
export function rebuildPendingPermissionProposal(input: PendingPermissionRecoveryInput): PendingPermissionRecoveryPlan {
  try {
    const steps = input.intent.steps;
    const observed = new Map(input.observed.map(item => [item.path, item]));
    if (observed.size !== input.observed.length
      || steps.some(step => !observed.has(step.path))) return fail('pending checkout observations do not cover the saved intent exactly');
    if (input.expectedRevision < 1) return fail('pending checkout revision is invalid');
    const receipt = input.record?.checkoutReceipts.find(item => item.root === input.intent.root);
    const archive = input.record?.checkoutCleanup.find(item => item.root === input.intent.root);
    const samePin = (left: typeof input.intent.pin, right: typeof input.intent.pin): boolean =>
      left.version === right.version && left.digest === right.digest && left.generation === right.generation
      && left.nodeExecutable === right.nodeExecutable;
    if (input.record && (input.record.revision !== input.expectedRevision || input.record.checkoutIntent?.id !== input.intent.id)) {
      return fail('fresh protected history differs from the pending intent');
    }
    if (checkoutReceiptHash(receipt) !== input.intent.previousReceiptHash
      || (receipt ? input.intent.previousPin === null || !samePin(receipt.pin, input.intent.previousPin)
        : input.intent.previousPin !== null)) return fail('pending previous receipt or pin differs from fresh protected history');
    if (receipt && archive) return fail('pending checkout has ambiguous verified and archived ownership');
    if (archive && (!samePin(archive.pin, input.intent.pin)
      || archive.ownedBlockHash !== input.intent.ownedBlockHashes.codexConfig
      || archive.previousReceiptHash !== input.intent.previousReceiptHash)) {
      return fail('pending cleanup archive differs from the saved pin or ownership');
    }
    if (input.tracked) return fail('project Codex config is tracked');
    const observedConfig = observed.get('.codex/config.toml');
    if (observedConfig === undefined || hash(input.currentConfig) !== hash(observedConfig.bytes)) return fail('current config differs from its exact observation');

    const planned: CheckoutEdit[] = [];
    for (const action of input.delivery.actions) {
      if (action.kind !== 'create' && action.kind !== 'update') continue;
      if (action.path === '.codex/config.toml' || action.path === '.gitignore') continue;
      const current = observed.get(action.path)?.bytes;
      const step = steps.find(item => item.path === action.path);
      if (!step && hash(current ?? null) !== sha256(Buffer.from(action.content))) {
        return fail(`delivery plan changes a path outside the pending checkout intent: ${action.path}`);
      }
      if (step && hash(current ?? null) === step.beforeHash) {
        planned.push({ subject: action.subject, path: action.path, beforeHash: hash(current ?? null), after: Buffer.from(action.content) });
      }
    }

    const configStep = steps.find(step => step.path === '.codex/config.toml');
    if (!configStep) return fail('pending checkout intent has no final config step');
    const currentConfigHash = hash(input.currentConfig);
    if (currentConfigHash === configStep.afterHash) {
      // The exact after-image is already present; replay intentionally receives
      // no candidate for a step that has already been completed.
    } else if (currentConfigHash === configStep.beforeHash) {
      let config;
      if (archive) {
        config = planLocalCodexConfigFromArchive({ current: input.currentConfig, tracked: input.tracked, archive,
          paths: { entrypoint: input.pin.entrypoint, registration: input.pin.registration } });
      } else if (receipt) {
        config = planLocalCodexConfig({ mode: 'setup', current: input.currentConfig, pin: input.pin,
          ownedBlockHash: receipt.ownedBlockHashes.codexConfig, tracked: input.tracked,
          history: { verifiedRevision: receipt.verifiedRevision, revokedAt: receipt.revokedAt } });
        if (checkoutWasRevoked(input.record!, input.intent.root) || config.kind === 'needs-action') {
          if (!samePin(receipt.pin, input.intent.pin)) return fail('pending restoration requires the exact previous receipt pin');
          config = planLocalCodexConfigRestoration({ current: input.currentConfig, tracked: input.tracked,
            previous: { ownedBlockHash: receipt.ownedBlockHashes.codexConfig, pin: input.pin } });
        }
      } else {
        config = planLocalCodexConfig({ mode: 'setup', current: input.currentConfig, pin: input.pin,
          ownedBlockHash: null, tracked: input.tracked, history: null });
      }
      if (!('after' in config) || config.after === null || hash(config.after) !== configStep.afterHash
        || config.ownedBlockHash !== input.intent.ownedBlockHashes.codexConfig) {
        return fail('current config cannot reproduce the saved pending after-image');
      }
      planned.push({ subject: configStep.subject, path: configStep.path, beforeHash: configStep.beforeHash, after: config.after });
    } else return fail('current config matches neither the saved before nor after image');

    const ignoreAction = input.delivery.actions.find(action => action.path === '.gitignore');
    const ignoreCurrent = observed.get('.gitignore')?.bytes ?? null;
    const ignoreBase = ignoreAction?.kind === 'create' || ignoreAction?.kind === 'update' ? Buffer.from(ignoreAction.content) : ignoreCurrent;
    const ignorePlan = planConfigIgnore(ignoreBase);
    if (!('after' in ignorePlan) || ignorePlan.after === null) return fail('managed ignore image cannot be reconstructed');
    const ignoreStep = steps.find(step => step.path === '.gitignore');
    if (ignoreStep && hash(ignoreCurrent) === ignoreStep.beforeHash) {
      if (hash(ignorePlan.after) !== ignoreStep.afterHash) return fail('managed ignore image differs from the saved pending after-image');
      planned.push({ subject: ignoreStep.subject, path: ignoreStep.path, beforeHash: ignoreStep.beforeHash, after: ignorePlan.after });
    }
    const replayObserved = steps.map(step => observed.get(step.path)!);
    const replay = rebuildPendingCheckoutEdits({ intent: input.intent, observed: replayObserved, planned });
    if (!replay.ok) return fail(replay.reason);
    const proposalObserved = input.observed.map(item => ({ path: item.path, sha256: hash(item.bytes) }));
    const currentByPath = new Map(input.observed.map(item => [item.path, item.bytes]));
    const descriptorEdits = replay.edits.map(edit => {
      const current = currentByPath.get(edit.path) ?? null;
      const currentHash = hash(current);
      return currentHash === hash(edit.after)
        ? { ...edit, beforeHash: currentHash, after: current }
        : { ...edit, beforeHash: currentHash };
    });
    const proposalInput: PermissionProposalInput = { binding: input.binding, root: input.intent.root,
      expectedRevision: input.expectedRevision, capability: input.capability, scope: input.scope,
      generationPlan: input.generationPlan, pin: input.pin, ownedBlockHashes: input.intent.ownedBlockHashes,
      edits: descriptorEdits, observed: proposalObserved.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0), options: input.options };
    buildPermissionProposal(proposalInput);
    return { ok: true, proposalInput, edits: replay.edits };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
