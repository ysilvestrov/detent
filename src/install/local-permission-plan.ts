import { join } from 'node:path';
import type { ProtectedCapability, RegisteredWorktree } from '../mcp/registration.js';
import { sha256 } from '../runtime/contract.js';
import { checkoutWasRevoked, scopeHashFor, type OwnedBlockHashes, type ProjectBinding, type ProtectedRecord, type Scope } from '../runtime/project-record.js';
import type { ProtectedGenerationPlan } from '../runtime/store.js';
import { findBlock } from './blocks.js';
import type { CheckoutEdit } from './checkout-journal.js';
import { planConfigIgnore, planLocalCodexConfig, planLocalCodexConfigFromArchive, planLocalCodexConfigRestoration,
  type LocalConfigPlan, type ServerPin } from './codex-config.js';
import { buildPermissionProposal, type PermissionProposal, type PermissionProposalInput, type PermissionProposalOptions } from './permission-proposal.js';
import type { InstallPlan } from './plan.js';

type SuccessfulInstallPlan = Extract<InstallPlan, { ok: true }>;
type BeforeImages = Readonly<Record<string, Buffer | null>>;

export type LocalPermissionProposalInput = {
  binding: ProjectBinding;
  root: string;
  tracked: boolean;
  capability: ProtectedCapability;
  scope: Scope;
  generationPlan: ProtectedGenerationPlan;
  pin: ServerPin;
  record: ProtectedRecord | null;
  install: SuccessfulInstallPlan;
  /** Exact images used by the caller when it built `install`; null means absent. */
  before: BeforeImages;
  options: PermissionProposalOptions;
};

export type LocalPermissionPlanFailure = {
  ok: false;
  kind: 'conflict' | 'needs-action';
  reason: string;
  nextSupplement: string;
};

export type LocalPermissionPlanSuccess = {
  ok: true;
  decision: 'needs-fresh' | 'restoration' | 'reuse';
  status: 'proposal' | 'active';
  proposal: PermissionProposal;
  proposalInput: PermissionProposalInput;
  edits: readonly CheckoutEdit[];
  generationPlan: ProtectedGenerationPlan;
  scope: Scope;
  scopeHash: string;
  pin: ServerPin;
  ownedBlockHashes: OwnedBlockHashes;
  worktree: RegisteredWorktree;
};

export type LocalPermissionPlan = LocalPermissionPlanSuccess | LocalPermissionPlanFailure;

const fail = (kind: LocalPermissionPlanFailure['kind'], reason: string, nextSupplement: string): LocalPermissionPlanFailure =>
  ({ ok: false, kind, reason, nextSupplement });

function sameIdentity(left: { version: string; digest: string }, right: { version: string; digest: string }): boolean {
  return left.version === right.version && left.digest === right.digest;
}

function sameBinding(record: ProtectedRecord, binding: ProjectBinding): boolean {
  return record.mainRoot === binding.mainRoot && record.gitCommonDir === binding.gitCommonDir
    && record.gitExecutable === binding.gitExecutable && record.gitCommonIdentity.dev === binding.gitCommonIdentity.dev
    && record.gitCommonIdentity.ino === binding.gitCommonIdentity.ino;
}

function baseline(input: LocalPermissionProposalInput, path: string): Buffer | null | LocalPermissionPlanFailure {
  if (!Object.hasOwn(input.before, path)) {
    return fail('needs-action', `checkout baseline is missing for ${path}`,
      `supply the exact current bytes or an explicit null absence for ${path}`);
  }
  const value = input.before[path];
  if (value !== null && !Buffer.isBuffer(value)) {
    return fail('needs-action', `checkout baseline is invalid for ${path}`,
      `supply the exact current bytes or an explicit null absence for ${path}`);
  }
  return value === null ? null : Buffer.from(value);
}

function blockHash(bytes: Buffer | null): string | null | LocalPermissionPlanFailure {
  if (bytes === null) return null;
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) return fail('needs-action', 'constitution file is not exact UTF-8', 'supply a safe exact constitution baseline');
  const found = findBlock(text);
  if (found.kind === 'broken') return fail('conflict', `constitution block is ambiguous: ${found.reason}`, 'repair the managed constitution markers');
  return found.kind === 'none' ? null : sha256(Buffer.from(text.slice(found.start, found.end)));
}

function configFailure(plan: LocalConfigPlan): plan is Extract<LocalConfigPlan, { kind: 'conflict' | 'needs-action' }> {
  return plan.kind === 'conflict' || plan.kind === 'needs-action';
}

function exactReceiptPin(receipt: ProtectedRecord['checkoutReceipts'][number], input: LocalPermissionProposalInput): boolean {
  return sameIdentity(receipt.pin, input.capability) && receipt.pin.generation === input.generationPlan.generation
    && receipt.pin.nodeExecutable === input.pin.node;
}

/** Pure assembly from observations already trusted by the coordinator. It does
 * not read the checkout, establish Git membership, grant consent, or write. */
export function planLocalPermissionProposal(input: LocalPermissionProposalInput): LocalPermissionPlan {
  if (input.record?.checkoutIntent !== null && input.record?.checkoutIntent !== undefined) {
    return fail('needs-action', 'a checkout transaction is already pending',
      'supply an exact replay of the current protected checkout intent');
  }
  if (input.record && !sameBinding(input.record, input.binding)) {
    return fail('conflict', 'protected project binding differs from the observed binding',
      'supply the protected record for this exact Git binding or complete explicit revoke');
  }

  const actionPaths = new Set<string>();
  for (const action of input.install.actions) {
    const key = action.path.toLowerCase();
    if (actionPaths.has(key)) return fail('conflict', `delivery plan repeats ${action.path}`, 'supply a successful delivery plan with one action per path');
    actionPaths.add(key);
    const current = baseline(input, action.path);
    if (typeof current === 'object' && current !== null && 'ok' in current) return current;
  }
  const configBefore = baseline(input, '.codex/config.toml');
  if (typeof configBefore === 'object' && configBefore !== null && 'ok' in configBefore) return configBefore;

  const edits: CheckoutEdit[] = [];
  const observed = new Map<string, string | null>();
  const afterByPath = new Map<string, Buffer | null>();
  const hash = (bytes: Buffer | null): string | null => bytes === null ? null : sha256(bytes);
  for (const action of input.install.actions) {
    const before = input.before[action.path] as Buffer | null;
    observed.set(action.path, hash(before));
    if (action.path === '.gitignore') continue;
    const after = action.kind === 'create' || action.kind === 'update' ? Buffer.from(action.content) : before;
    afterByPath.set(action.path, after);
    if (action.kind === 'create' || action.kind === 'update') {
      edits.push({ subject: action.subject, path: action.path, beforeHash: hash(before), after });
    }
  }

  const ignoreAction = input.install.actions.find(action => action.path === '.gitignore');
  if (!ignoreAction) return fail('needs-action', 'delivery plan has no .gitignore observation', 'supply the successful planInstall result including .gitignore');
  const ignoreBefore = input.before['.gitignore'] as Buffer | null;
  const ignoreDelivery = ignoreAction.kind === 'create' || ignoreAction.kind === 'update' ? Buffer.from(ignoreAction.content) : ignoreBefore;
  const ignorePlan = planConfigIgnore(ignoreDelivery);
  if (!('after' in ignorePlan)) return fail(ignorePlan.kind, ignorePlan.reason,
    'repair the exact managed ignore markers and rebuild the delivery plan');
  if (ignorePlan.after === null || ignorePlan.ownedBlockHash === null) {
    return fail('needs-action', 'managed config ignore image could not be assembled', 'supply an exact writable .gitignore baseline');
  }
  afterByPath.set('.gitignore', ignorePlan.after);
  const ignoreChanged = ignoreBefore === null || !ignoreBefore.equals(ignorePlan.after);
  if (ignoreChanged) {
    const index = input.install.actions.findIndex(action => action.path === '.gitignore');
    const following = new Set(input.install.actions.slice(index + 1).map(action => action.path));
    const insertion = edits.findIndex(edit => following.has(edit.path));
    const edit: CheckoutEdit = { subject: 'gitignore', path: '.gitignore', beforeHash: hash(ignoreBefore), after: ignorePlan.after };
    if (insertion < 0) edits.push(edit); else edits.splice(insertion, 0, edit);
  }

  const receipt = input.record?.checkoutReceipts.find(item => item.root === input.root);
  const archive = input.record?.checkoutCleanup.find(item => item.root === input.root);
  if (receipt && archive) return fail('conflict', 'checkout has both verified and archived ownership', 'repair the protected checkout history before planning');
  if (archive && input.record?.cleanupPending.includes(input.root)) {
    return fail('needs-action', 'interrupted checkout cleanup is still pending', 'complete verified cleanup recovery for this checkout');
  }

  let configPlan: LocalConfigPlan;
  let decision: LocalPermissionPlanSuccess['decision'] = 'needs-fresh';
  let restoration = false;
  if (archive) {
    if (!sameIdentity(archive.pin, input.capability) || archive.pin.generation !== input.generationPlan.generation
      || archive.pin.nodeExecutable !== input.pin.node) {
      return fail('needs-action', 'archived checkout pin differs from the proposed runtime',
        'supply the exact archived generation, Node, package identity and derived paths');
    }
    configPlan = planLocalCodexConfigFromArchive({ current: configBefore, tracked: input.tracked, archive,
      paths: { entrypoint: input.pin.entrypoint, registration: input.pin.registration } });
    restoration = true;
  } else if (receipt) {
    configPlan = planLocalCodexConfig({ mode: 'setup', current: configBefore, pin: input.pin,
      ownedBlockHash: receipt.ownedBlockHashes.codexConfig, tracked: input.tracked,
      history: { verifiedRevision: receipt.verifiedRevision, revokedAt: receipt.revokedAt } });
    if (checkoutWasRevoked(input.record!, input.root) || configPlan.kind === 'needs-action') {
      if (!exactReceiptPin(receipt, input)) {
        return fail('needs-action', 'receipt-backed restoration requires its exact previous runtime pin',
          'supply the verified receipt generation, Node, package identity and derived paths');
      }
      configPlan = planLocalCodexConfigRestoration({ current: configBefore, tracked: input.tracked,
        previous: { ownedBlockHash: receipt.ownedBlockHashes.codexConfig, pin: input.pin } });
      restoration = true;
    }
  } else {
    configPlan = planLocalCodexConfig({ mode: 'setup', current: configBefore, pin: input.pin,
      ownedBlockHash: null, tracked: input.tracked, history: null });
  }
  if (configFailure(configPlan)) return fail(configPlan.kind, configPlan.reason,
    'supply verified ownership evidence or repair the exact local configuration drift');
  if (configPlan.after === null || configPlan.ownedBlockHash === null) {
    return fail('needs-action', 'Codex configuration image could not be assembled', 'supply exact local configuration ownership evidence');
  }
  if (restoration) decision = 'restoration';
  else if (input.record?.enabled) {
    const wantedScope = scopeHashFor(input.binding, input.capability, input.scope);
    const reusableScope = input.record.scopes.some(item => sameIdentity(item, input.capability)
      && item.setupPolicy === input.scope.setupPolicy && item.scopeHash === wantedScope);
    const revokedRoot = checkoutWasRevoked(input.record, input.root);
    if (reusableScope && !revokedRoot) decision = 'reuse';
  }

  observed.set('.codex/config.toml', hash(configBefore));
  edits.push({ subject: 'codexConfig', path: '.codex/config.toml', beforeHash: hash(configBefore), after: configPlan.after });
  afterByPath.set('.codex/config.toml', configPlan.after);

  const agentsHash = blockHash(afterByPath.get('AGENTS.md') ?? null);
  if (typeof agentsHash === 'object' && agentsHash !== null) return agentsHash;
  const claudeHash = blockHash(afterByPath.get('CLAUDE.md') ?? null);
  if (typeof claudeHash === 'object' && claudeHash !== null) return claudeHash;
  const ownedBlockHashes: OwnedBlockHashes = {
    agents: agentsHash, claude: claudeHash, configIgnore: ignorePlan.ownedBlockHash, codexConfig: configPlan.ownedBlockHash,
  };
  const proposalInput: PermissionProposalInput = {
    binding: input.binding, root: input.root, expectedRevision: input.record?.revision ?? null,
    capability: input.capability, scope: input.scope, generationPlan: input.generationPlan, pin: input.pin,
    ownedBlockHashes, edits,
    observed: [...observed].map(([path, sha256]) => ({ path, sha256 })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    options: input.options,
  };
  let proposal: PermissionProposal;
  try { proposal = buildPermissionProposal(proposalInput); }
  catch (error) {
    return fail('conflict', error instanceof Error ? error.message : String(error), 'supply a canonical supported checkout plan and exact observations');
  }
  const status = receipt && exactReceiptPin(receipt, input) && input.record?.enabled
    && input.record.worktrees.some(tree => tree.root === input.root && tree.state === 'active')
    && edits.every(edit => edit.after !== null && edit.beforeHash === sha256(edit.after)) ? 'active' : 'proposal';
  const scopeHash = scopeHashFor(input.binding, input.capability, input.scope);
  return { ok: true, decision, status, proposal, proposalInput, edits, generationPlan: input.generationPlan,
    scope: input.scope, scopeHash, pin: input.pin, ownedBlockHashes,
    worktree: { root: input.root, configPath: join(input.root, '.codex', 'config.toml'), version: input.capability.version,
      digest: input.capability.digest, state: status === 'active' ? 'active' : 'pending' } };
}
