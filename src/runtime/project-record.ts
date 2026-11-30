import { join } from 'node:path';
import { parseRegistrationFields, protectedAbsolutePath, type ProjectRegistration, type ProtectedCapability, type RuntimeIdentity } from '../mcp/registration.js';
import type { Subject } from '../install/plan.js';
import { safeComponent, sha256 } from './contract.js';

type GitCommonIdentity = { dev: string; ino: string };
export type ProjectBinding = Pick<ProjectRegistration, 'mainRoot' | 'gitCommonDir' | 'gitExecutable'> & { gitCommonIdentity: GitCommonIdentity };
export const CURRENT_SETUP_POLICY = 'local-config-v1' as const;
export type Scope = {
  consumerScope: 'codex-local-project';
  setupPolicy: typeof CURRENT_SETUP_POLICY | 'standard-contract-v2';
  nodeExecutable: string;
};
export type ConsentReceipt = { source: 'interactive-user' | 'native-host-approval'; operatorAssumption: ':workspace' };
export type ScopeRecord = RuntimeIdentity & Scope & ConsentReceipt & { scopeHash: string };
export type CheckoutStep = { subject: Subject | 'codexConfig'; path: string; beforeHash: string | null; afterHash: string | null };
export type CheckoutPin = RuntimeIdentity & { generation: string; nodeExecutable: string };
export type OwnedBlockHashes = { agents: string | null; claude: string | null; configIgnore: string | null; codexConfig: string };
export type CheckoutIntentInput = { generation: string; steps: readonly CheckoutStep[]; ownedBlockHashes: OwnedBlockHashes };
export type CheckoutReceipt = {
  root: string; pin: CheckoutPin; scopeHash: string; verifiedRevision: number; revokedAt: number | null;
  transactionId: string; ownedBlockHashes: OwnedBlockHashes; approval: ConsentReceipt | null;
  verificationKind?: 'local-file';
};
export type CheckoutIntent = {
  root: string; pin: CheckoutPin; scopeHash: string; startedRevision: number; revokedAt: number | null;
  previousPin: CheckoutPin | null; previousReceiptHash: string | null; id: string;
  steps: readonly CheckoutStep[]; completed: number; ownedBlockHashes: OwnedBlockHashes; approval: ConsentReceipt | null;
};
export type CheckoutCleanup = {
  root: string; cutoff: number; transactionId: string; previousReceiptHash: string | null;
  pin: CheckoutPin; beforeHash: string | null; afterHash: string; ownedBlockHash: string;
};
export type ProtectedRecord = Omit<ProjectRegistration, 'schemaVersion' | 'capabilities'> & ProjectBinding & {
  schemaVersion: 2; capabilities: ProtectedCapability[]; scopes: ScopeRecord[]; cleanupPending: string[]; revokedAt: number | null;
  checkoutReceipts: CheckoutReceipt[]; checkoutIntent: CheckoutIntent | null; checkoutCleanup: CheckoutCleanup[];
};

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const lockPathKey = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path;
const runtimeKey = ({ version, digest }: RuntimeIdentity): string => `${version}/${digest}`;
const HASH = /^[a-f0-9]{64}$/;
const GENERATION = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_CHECKOUT_STEPS = 512;

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  if (Object.keys(value).some(key => !keys.includes(key)) || keys.some(key => !Object.hasOwn(value, key))) {
    throw new Error(`invalid protected ${label}: unknown or missing field`);
  }
}

function parseGitCommonIdentity(value: unknown): GitCommonIdentity {
  if (!object(value)) throw new Error('invalid protected Git common directory identity');
  exactKeys(value, ['dev', 'ino'], 'Git common directory identity');
  if (typeof value.dev !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value.dev)
    || typeof value.ino !== 'string' || !/^[1-9][0-9]*$/.test(value.ino)) {
    throw new Error('invalid protected Git common directory identity');
  }
  return { dev: value.dev, ino: value.ino };
}

export function projectIdFor(binding: ProjectBinding): string {
  protectedAbsolutePath(binding.gitExecutable, 'Git executable');
  return sha256(JSON.stringify([
    lockPathKey(protectedAbsolutePath(binding.mainRoot, 'main root')),
    lockPathKey(protectedAbsolutePath(binding.gitCommonDir, 'Git common directory')),
  ]));
}

function parseScope(value: Record<string, unknown>): Scope {
  if (value.consumerScope !== 'codex-local-project') throw new Error('unsupported protected consumer scope');
  if (value.setupPolicy !== CURRENT_SETUP_POLICY && value.setupPolicy !== 'standard-contract-v2') {
    throw new Error('unsupported protected setup policy');
  }
  return { consumerScope: value.consumerScope, setupPolicy: value.setupPolicy, nodeExecutable: protectedAbsolutePath(value.nodeExecutable, 'Node executable') };
}

export function parseConsentReceipt(value: unknown): ConsentReceipt {
  if (!object(value) || (value.source !== 'interactive-user' && value.source !== 'native-host-approval')) {
    throw new Error('invalid protected consent source');
  }
  if (value.operatorAssumption !== ':workspace') throw new Error('invalid protected consent operator assumption');
  return { source: value.source, operatorAssumption: value.operatorAssumption };
}

function checkoutApproval(value: unknown): ConsentReceipt | null {
  if (value === null) return null;
  const receipt = parseConsentReceipt(value);
  exactKeys(value as Record<string, unknown>, ['source', 'operatorAssumption'], 'checkout approval');
  return receipt;
}

function hash(value: unknown, label: string): string {
  if (typeof value !== 'string' || !HASH.test(value)) throw new Error(`invalid protected ${label} hash`);
  return value;
}

function optionalHash(value: unknown, label: string): string | null {
  return value === null ? null : hash(value, label);
}

function generation(value: unknown): string {
  if (typeof value !== 'string' || !GENERATION.test(value)) throw new Error('invalid protected checkout generation');
  return value;
}

function checkoutRevision(value: unknown, limit: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > limit) {
    throw new Error('invalid protected checkout revision');
  }
  return value;
}

function blocks(value: unknown): OwnedBlockHashes {
  if (!object(value)) throw new Error('invalid protected checkout owned blocks');
  exactKeys(value, ['agents', 'claude', 'configIgnore', 'codexConfig'], 'checkout owned blocks');
  return {
    agents: optionalHash(value.agents, 'AGENTS block'), claude: optionalHash(value.claude, 'CLAUDE block'),
    configIgnore: optionalHash(value.configIgnore, 'config ignore block'), codexConfig: hash(value.codexConfig, 'Codex config block'),
  };
}

function checkoutPath(subject: unknown, path: string): subject is CheckoutStep['subject'] {
  switch (subject) {
    case 'block': return path === 'AGENTS.md' || path === 'CLAUDE.md';
    case 'detentJson': return path === 'detent.json';
    case 'gitignore': return path === '.gitignore';
    case 'manifest': return path === '.detent/manifest.json';
    case 'codexConfig': return path === '.codex/config.toml';
    case 'skill': {
      const [host, skills, name, ...rest] = path.split('/');
      return (host === '.agents' || host === '.claude') && skills === 'skills' && typeof name === 'string'
        && /^detent-[a-z][a-z0-9-]*$/.test(name) && rest.length > 0 && rest.every(safeComponent);
    }
    default: return false;
  }
}

function checkoutSteps(value: unknown): CheckoutStep[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_CHECKOUT_STEPS) throw new Error('invalid protected checkout step count');
  const paths = new Set<string>();
  const steps = Array.from(value, (entry): CheckoutStep => {
    if (!object(entry)) throw new Error('invalid protected checkout step');
    exactKeys(entry, ['subject', 'path', 'beforeHash', 'afterHash'], 'checkout step');
    const { path, subject } = entry;
    if (typeof path !== 'string' || path.length > 512 || !checkoutPath(subject, path)) throw new Error('invalid protected checkout subject or path');
    const key = path.toLowerCase();
    if (paths.has(key)) throw new Error('duplicate protected checkout path');
    paths.add(key);
    const beforeHash = optionalHash(entry.beforeHash, 'checkout before');
    const afterHash = optionalHash(entry.afterHash, 'checkout after');
    if (afterHash === null && beforeHash !== null) throw new Error('checkout journal cannot delete an existing file');
    return { subject, path, beforeHash, afterHash };
  });
  for (const path of paths) {
    if (path.split('/').slice(0, -1).some((_, index, parts) => paths.has(parts.slice(0, index + 1).join('/')))) {
      throw new Error('protected checkout path is also a file ancestor');
    }
  }
  const native = steps.at(-1);
  if (native?.subject !== 'codexConfig' || native.afterHash === null) throw new Error('protected checkout requires the Codex config as its final step');
  return steps;
}

export function parseCheckoutIntentInput(value: unknown): CheckoutIntentInput {
  if (!object(value)) throw new Error('invalid protected checkout intent input');
  exactKeys(value, ['generation', 'steps', 'ownedBlockHashes'], 'checkout intent input');
  return { generation: generation(value.generation), steps: checkoutSteps(value.steps), ownedBlockHashes: blocks(value.ownedBlockHashes) };
}

function checkoutPin(value: unknown, capabilities: readonly ProtectedCapability[]): CheckoutPin {
  if (!object(value)) throw new Error('invalid protected checkout pin');
  exactKeys(value, ['version', 'digest', 'generation', 'nodeExecutable'], 'checkout pin');
  const pin = capabilities.find(item => item.version === value.version && item.digest === value.digest);
  if (!pin) throw new Error('protected checkout pin has no matching capability');
  return { version: pin.version, digest: pin.digest, generation: generation(value.generation), nodeExecutable: protectedAbsolutePath(value.nodeExecutable, 'checkout Node executable') };
}

export function checkoutTransactionId(projectId: string, intent: Omit<CheckoutIntent, 'id' | 'completed'>): string {
  const { root, pin, scopeHash, startedRevision, revokedAt, previousPin, previousReceiptHash, steps, ownedBlockHashes, approval } = intent;
  return sha256(JSON.stringify(['detent-checkout-transaction-v1', projectId, root, pin, scopeHash, startedRevision, revokedAt,
    previousPin, previousReceiptHash, steps, ownedBlockHashes, approval]));
}

export function checkoutReceiptHash(receipt: CheckoutReceipt | undefined): string | null {
  return receipt === undefined ? null : sha256(JSON.stringify(receipt));
}

type CheckoutHistory = Pick<ProtectedRecord, 'revokedAt' | 'cleanupPending' | 'checkoutReceipts' | 'checkoutCleanup'>;

export function checkoutWasRevoked(record: CheckoutHistory, root: string): boolean {
  const cutoff = record.revokedAt;
  return cutoff !== null && (record.cleanupPending.includes(root) || record.checkoutCleanup.some(item => item.root === root)
    || record.checkoutReceipts.some(item => item.root === root && item.verifiedRevision <= cutoff));
}

function checkoutState(value: Record<string, unknown>, record: Pick<ProtectedRecord, 'projectId' | 'enabled' | 'revision' | 'worktrees' | 'capabilities' | 'scopes' | 'revokedAt' | 'cleanupPending'>): Pick<ProtectedRecord, 'checkoutReceipts' | 'checkoutIntent' | 'checkoutCleanup'> {
  const { projectId, enabled, revision, worktrees, capabilities, scopes, revokedAt, cleanupPending } = record;
  if (!Array.isArray(value.checkoutReceipts) || value.checkoutReceipts.length > worktrees.length) throw new Error('invalid protected checkout receipts');
  const inventory = new Map(worktrees.map(tree => [tree.root, tree]));
  const receipts = new Map<string, CheckoutReceipt>();
  for (const entry of value.checkoutReceipts) {
    if (!object(entry)) throw new Error('invalid protected checkout receipt');
    const required = ['root', 'pin', 'scopeHash', 'verifiedRevision', 'revokedAt', 'transactionId', 'ownedBlockHashes', 'approval'] as const;
    if (Object.keys(entry).some(key => ![...required, 'verificationKind'].includes(key))
      || required.some(key => !Object.hasOwn(entry, key))) {
      throw new Error('invalid protected checkout receipt: unknown or missing field');
    }
    const hasVerificationKind = Object.hasOwn(entry, 'verificationKind');
    if (hasVerificationKind && entry.verificationKind !== 'local-file') {
      throw new Error('invalid protected checkout verification kind');
    }
    const root = protectedAbsolutePath(entry.root, 'checkout receipt root');
    if (!inventory.has(root) || receipts.has(root)) throw new Error('invalid protected checkout receipt root');
    const verifiedRevision = checkoutRevision(entry.verifiedRevision, revision);
    const cutoff = entry.revokedAt === null ? null : checkoutRevision(entry.revokedAt, verifiedRevision - 1);
    if (cutoff !== null && (revokedAt === null || cutoff > revokedAt)) throw new Error('invalid protected checkout receipt cutoff');
    if (revokedAt !== null && cutoff !== revokedAt && verifiedRevision >= revokedAt) throw new Error('invalid protected checkout receipt chronology');
    receipts.set(root, { root, pin: checkoutPin(entry.pin, capabilities), scopeHash: hash(entry.scopeHash, 'checkout scope'),
      verifiedRevision, revokedAt: cutoff, transactionId: hash(entry.transactionId, 'checkout transaction'),
      ownedBlockHashes: blocks(entry.ownedBlockHashes), approval: checkoutApproval(entry.approval),
      ...(hasVerificationKind ? { verificationKind: 'local-file' as const } : {}) });
  }
  for (const tree of worktrees) {
    if (tree.state !== 'active') continue;
    const receipt = receipts.get(tree.root);
    const scope = scopes.find(item => runtimeKey(item) === runtimeKey(tree));
    if (!receipt || !scope || runtimeKey(receipt.pin) !== runtimeKey(tree) || receipt.pin.nodeExecutable !== scope.nodeExecutable
      || receipt.revokedAt !== revokedAt || receipt.scopeHash !== scope.scopeHash) {
      throw new Error('active worktree has no matching verified checkout receipt');
    }
    if (scope.setupPolicy === CURRENT_SETUP_POLICY && receipt.verificationKind !== 'local-file') {
      throw new Error('active current checkout receipt requires local-file verification kind');
    }
  }
  if (!Array.isArray(value.checkoutCleanup) || value.checkoutCleanup.length > worktrees.length) throw new Error('invalid protected checkout cleanup evidence');
  const cleanup = new Map<string, CheckoutCleanup>();
  for (const entry of value.checkoutCleanup) {
    if (!object(entry) || revokedAt === null) throw new Error('invalid protected checkout cleanup evidence');
    exactKeys(entry, ['root', 'cutoff', 'transactionId', 'previousReceiptHash', 'pin', 'beforeHash', 'afterHash', 'ownedBlockHash'], 'checkout cleanup evidence');
    const root = protectedAbsolutePath(entry.root, 'checkout cleanup root');
    if (inventory.get(root)?.state !== 'pending' || cleanup.has(root)) throw new Error('invalid protected checkout cleanup root');
    const cutoff = checkoutRevision(entry.cutoff, revokedAt);
    const previous = receipts.get(root);
    const previousReceiptHash = checkoutReceiptHash(previous);
    if (entry.previousReceiptHash !== previousReceiptHash || (previous && previous.verifiedRevision >= cutoff)) {
      throw new Error('protected checkout cleanup evidence does not match its prior receipt');
    }
    cleanup.set(root, {
      root, cutoff, transactionId: hash(entry.transactionId, 'canceled checkout transaction'), previousReceiptHash,
      pin: checkoutPin(entry.pin, capabilities), beforeHash: optionalHash(entry.beforeHash, 'checkout cleanup before'),
      afterHash: hash(entry.afterHash, 'checkout cleanup after'), ownedBlockHash: hash(entry.ownedBlockHash, 'checkout cleanup block'),
    });
  }
  const checkoutReceipts = [...receipts.values()];
  const checkoutCleanup = [...cleanup.values()];
  const raw = value.checkoutIntent;
  if (raw === null) return { checkoutReceipts, checkoutIntent: null, checkoutCleanup };
  if (!enabled || !object(raw)) throw new Error('invalid protected checkout intent');
  exactKeys(raw, ['root', 'pin', 'scopeHash', 'startedRevision', 'revokedAt', 'previousPin', 'previousReceiptHash', 'id', 'steps', 'completed', 'ownedBlockHashes', 'approval'], 'checkout intent');
  const root = protectedAbsolutePath(raw.root, 'checkout intent root');
  const pin = checkoutPin(raw.pin, capabilities);
  const tree = inventory.get(root);
  const scope = scopes.find(item => runtimeKey(item) === runtimeKey(pin));
  if (!scope || tree?.state !== 'pending' || runtimeKey(tree) !== runtimeKey(pin) || raw.scopeHash !== scope.scopeHash || pin.nodeExecutable !== scope.nodeExecutable) {
    throw new Error('protected checkout intent has no matching pending root, pin or scope');
  }
  if (cleanup.has(root) && cleanupPending.includes(root)) throw new Error('protected checkout intent supersedes unresolved cleanup evidence');
  const previous = receipts.get(root);
  const previousPin = raw.previousPin === null ? null : checkoutPin(raw.previousPin, capabilities);
  const previousReceiptHash = checkoutReceiptHash(previous);
  if (JSON.stringify(previousPin) !== JSON.stringify(previous?.pin ?? null) || raw.previousReceiptHash !== previousReceiptHash) {
    throw new Error('protected checkout intent does not match the previous receipt');
  }
  const startedRevision = checkoutRevision(raw.startedRevision, revision);
  if (raw.revokedAt !== revokedAt || startedRevision <= (revokedAt ?? 0) || startedRevision <= (previous?.verifiedRevision ?? 0)) {
    throw new Error('invalid protected checkout intent cutoff or starting revision');
  }
  const steps = checkoutSteps(raw.steps);
  const completed = revision - startedRevision;
  if (raw.completed !== completed || completed > steps.length) throw new Error('invalid protected checkout checkpoint');
  const unsigned = { root, pin, scopeHash: scope.scopeHash, startedRevision, revokedAt, previousPin, previousReceiptHash,
    steps, ownedBlockHashes: blocks(raw.ownedBlockHashes), approval: checkoutApproval(raw.approval) };
  const archived = cleanup.get(root);
  if (archived && (JSON.stringify(pin) !== JSON.stringify(archived.pin) || unsigned.ownedBlockHashes.codexConfig !== archived.ownedBlockHash)) {
    throw new Error('archived checkout requires its exact pin and block baseline to be verified before transition');
  }
  if (unsigned.approval === null && checkoutWasRevoked({ revokedAt, cleanupPending, checkoutReceipts, checkoutCleanup }, root)) {
    throw new Error('protected checkout restoration requires fresh consent');
  }
  const id = checkoutTransactionId(projectId, unsigned);
  if (raw.id !== id) throw new Error('invalid protected checkout transaction identity');
  return { checkoutReceipts, checkoutIntent: { ...unsigned, id, completed }, checkoutCleanup };
}

export function scopeHashFor(binding: ProjectBinding, capability: ProtectedCapability, scope: Scope): string {
  const projectId = projectIdFor(binding);
  const { dev, ino } = parseGitCommonIdentity(binding.gitCommonIdentity);
  const checkedScope = parseScope(scope);
  const checkedCapability = parseRegistrationFields({
    mainRoot: binding.mainRoot, gitCommonDir: binding.gitCommonDir, gitExecutable: binding.gitExecutable,
    projectId, revision: 1, enabled: true,
    capabilities: [capability],
    worktrees: [{ root: binding.mainRoot, configPath: join(binding.mainRoot, '.codex', 'config.toml'), version: capability.version, digest: capability.digest, state: 'pending' }],
  }, true).capabilities[0]!;
  const reviewers = [...checkedCapability.reviewers].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map(({ provider, id, executable, model }) => [provider, id, executable, model]);
  // The ordered UTF-8 JSON array binds project identity, package pin, and exact
  // rights. Approval attribution and readiness evidence are outside this hash.
  return sha256(JSON.stringify([
    'detent-cross-review-scope-v3', checkedScope.consumerScope, checkedScope.setupPolicy,
    projectId, binding.mainRoot, binding.gitCommonDir, [dev, ino], binding.gitExecutable, checkedScope.nodeExecutable,
    checkedCapability.version, checkedCapability.digest, 'cross_review', 'approve', 'committed-text-only', reviewers,
  ]));
}

export function parseProtectedRecord(value: unknown): ProtectedRecord {
  if (!object(value)) throw new Error('invalid protected record');
  exactKeys(value, ['schemaVersion', 'projectId', 'revision', 'enabled', 'mainRoot', 'gitCommonDir', 'gitCommonIdentity', 'gitExecutable', 'capabilities', 'worktrees', 'scopes', 'cleanupPending', 'revokedAt', 'checkoutReceipts', 'checkoutIntent', 'checkoutCleanup'], 'record');
  if (value.schemaVersion !== 2) throw new Error('invalid protected schema version');
  const registration = { ...parseRegistrationFields(value, true), gitCommonIdentity: parseGitCommonIdentity(value.gitCommonIdentity) };
  if (registration.projectId !== projectIdFor(registration)) throw new Error('invalid protected project identity');
  if (!Array.isArray(value.scopes) || !Array.isArray(value.cleanupPending)) throw new Error('invalid protected scope or cleanup entries');
  const scopes = value.scopes.map((entry): ScopeRecord => {
    if (!object(entry)) throw new Error('invalid protected scope');
    exactKeys(entry, ['version', 'digest', 'consumerScope', 'setupPolicy', 'nodeExecutable', 'scopeHash', 'source', 'operatorAssumption'], 'scope');
    const capability = registration.capabilities.find(item => item.version === entry.version && item.digest === entry.digest);
    if (!capability) throw new Error('protected scope has no matching capability');
    const scope = parseScope(entry);
    const receipt = parseConsentReceipt(entry);
    if (entry.scopeHash !== scopeHashFor(registration, capability, scope)) throw new Error('invalid protected scope hash');
    return { version: capability.version, digest: capability.digest, ...scope, scopeHash: entry.scopeHash as string, ...receipt };
  });
  const scopeKeys = new Set(scopes.map(runtimeKey));
  if (scopeKeys.size !== scopes.length) throw new Error('duplicate protected scope');
  for (const worktree of registration.worktrees) {
    if (worktree.state === 'active' && !scopeKeys.has(runtimeKey(worktree))) throw new Error('active worktree has no protected scope');
  }
  if (!registration.enabled && (scopes.length !== 0 || registration.worktrees.some(worktree => worktree.state !== 'pending'))) {
    throw new Error('disabled protected record requires pending worktrees and empty scopes');
  }
  const inventory = new Set(registration.worktrees.map(({ root }) => root));
  const cleanupPending = value.cleanupPending.map(root => protectedAbsolutePath(root, 'cleanup root'));
  if (new Set(cleanupPending).size !== cleanupPending.length || cleanupPending.some(root => !inventory.has(root))) {
    throw new Error('invalid protected cleanup roots: duplicate or outside inventory');
  }
  if (value.revokedAt !== null && (!Number.isSafeInteger(value.revokedAt) || (value.revokedAt as number) < 1 || (value.revokedAt as number) > registration.revision)) {
    throw new Error('invalid protected revocation cutoff');
  }
  if (cleanupPending.length > 0 && (value.revokedAt === null
    || cleanupPending.some(root => registration.worktrees.find(tree => tree.root === root)?.state !== 'pending'))) {
    throw new Error('protected cleanup requires a revocation cutoff and pending worktree');
  }
  const record = { ...registration, schemaVersion: 2 as const, scopes, cleanupPending, revokedAt: value.revokedAt as number | null };
  return { ...record, ...checkoutState(value, record) };
}
