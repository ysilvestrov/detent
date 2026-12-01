import type { ProtectedCapability } from '../mcp/registration.js';
import { protectedAbsolutePath } from '../mcp/registration.js';
import { safeComponent, sha256 } from '../runtime/contract.js';
import {
  CURRENT_SETUP_POLICY, parseCheckoutIntentInput, scopeHashFor,
  type CheckoutStep, type OwnedBlockHashes, type ProjectBinding, type Scope,
} from '../runtime/project-record.js';
import type { ProtectedGenerationPlan } from '../runtime/store.js';
import type { InstallHost, Target } from './args.js';
import { INSTALL_HOSTS, TARGETS } from './args.js';
import type { CheckoutEdit } from './checkout-journal.js';
import type { ServerPin } from './codex-config.js';

export type PermissionProposalOptions = {
  targets: readonly Target[];
  hosts: readonly InstallHost[];
  superpowers: 'yes' | 'no' | null;
};

export type PermissionProposalInput = {
  binding: ProjectBinding;
  root: string;
  expectedRevision: number | null;
  capability: ProtectedCapability;
  scope: Scope;
  generationPlan: ProtectedGenerationPlan;
  pin: ServerPin;
  ownedBlockHashes: OwnedBlockHashes;
  edits: readonly CheckoutEdit[];
  observed: readonly { path: string; sha256: string | null }[];
  options: PermissionProposalOptions;
};

export type PermissionProposal = { bytes: Buffer; sha256: string; steps: CheckoutStep[] };

const HASH = /^[a-f0-9]{64}$/;
const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function proposalError(message: string): never { throw new Error(`invalid permission proposal: ${message}`); }

function checkedRevision(value: number | null): number | null {
  if (value !== null && (!Number.isSafeInteger(value) || value < 1)) proposalError('expected revision must be null or a positive safe integer');
  return value;
}

function checkedGenerationPlan(value: ProtectedGenerationPlan): ProtectedGenerationPlan {
  const generation = value?.generation;
  const previousGeneration = value?.previousGeneration;
  if ((value?.kind !== 'reuse' && value?.kind !== 'publish') || typeof generation !== 'string' || !UUID_V4.test(generation)
    || (previousGeneration !== null && (typeof previousGeneration !== 'string' || !UUID_V4.test(previousGeneration)))
    || (value.kind === 'reuse' && previousGeneration !== generation)
    || (value.kind === 'publish' && previousGeneration === generation)) proposalError('invalid protected generation plan');
  return { kind: value.kind, previousGeneration, generation };
}

function checkedSelection<T extends string>(value: readonly T[], order: readonly T[], label: string, allowEmpty: boolean): T[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > order.length) proposalError(`invalid ${label} selection`);
  const canonical = order.filter(item => value.includes(item));
  if (canonical.length !== value.length || canonical.some((item, index) => item !== value[index])) proposalError(`invalid ${label} order or value`);
  return canonical;
}

function checkoutPath(path: string): boolean {
  if (path === 'AGENTS.md' || path === 'CLAUDE.md' || path === 'detent.json' || path === '.gitignore'
    || path === '.detent/manifest.json' || path === '.codex/config.toml') return true;
  const [host, skills, name, ...rest] = path.split('/');
  return (host === '.agents' || host === '.claude') && skills === 'skills' && typeof name === 'string'
    && /^detent-[a-z][a-z0-9-]*$/.test(name) && rest.length > 0 && rest.every(safeComponent);
}

function checkedObserved(value: PermissionProposalInput['observed'], steps: readonly CheckoutStep[]): { path: string; sha256: string | null }[] {
  if (!Array.isArray(value) || value.length < steps.length || value.length > 512) proposalError('invalid observed checkout file count');
  const paths = new Set<string>();
  const observed = value.map((entry) => {
    if (typeof entry !== 'object' || entry === null || typeof entry.path !== 'string' || entry.path.length > 512 || !checkoutPath(entry.path)
      || (entry.sha256 !== null && (typeof entry.sha256 !== 'string' || !HASH.test(entry.sha256)))) proposalError('invalid observed checkout path or hash');
    const key = entry.path.toLowerCase();
    if (paths.has(key)) proposalError('duplicate observed path');
    paths.add(key);
    return { path: entry.path, sha256: entry.sha256 };
  });
  const sorted = [...observed].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (sorted.some((entry, index) => entry.path !== observed[index]?.path)) proposalError('observed paths must use canonical order');
  const byPath = new Map(observed.map(entry => [entry.path, entry.sha256]));
  for (const step of steps) {
    if (!byPath.has(step.path) || byPath.get(step.path) !== step.beforeHash) {
      proposalError(`observed checkout hash does not match edit baseline: ${step.path}`);
    }
  }
  return observed;
}

export function buildPermissionProposal(input: PermissionProposalInput): PermissionProposal {
  const expectedRevision = checkedRevision(input.expectedRevision);
  const root = protectedAbsolutePath(input.root, 'permission proposal checkout root');
  const generationPlan = checkedGenerationPlan(input.generationPlan);
  const binding: ProjectBinding = {
    mainRoot: input.binding.mainRoot, gitCommonDir: input.binding.gitCommonDir,
    gitCommonIdentity: { dev: input.binding.gitCommonIdentity.dev, ino: input.binding.gitCommonIdentity.ino },
    gitExecutable: input.binding.gitExecutable,
  };
  const capability: ProtectedCapability = {
    version: input.capability.version, digest: input.capability.digest,
    reviewers: input.capability.reviewers.map(({ provider, id, executable, model }) => ({ provider, id, executable, model })),
  };
  const scope: Scope = {
    consumerScope: input.scope.consumerScope, setupPolicy: input.scope.setupPolicy, nodeExecutable: input.scope.nodeExecutable,
  };
  if (input.scope.setupPolicy !== CURRENT_SETUP_POLICY) proposalError('proposal requires the current setup policy');
  const nodeExecutable = protectedAbsolutePath(input.pin.node, 'permission proposal Node executable');
  if (nodeExecutable !== input.scope.nodeExecutable) proposalError('Node pin differs from scope Node executable');
  const entrypoint = protectedAbsolutePath(input.pin.entrypoint, 'permission proposal entrypoint');
  const registration = protectedAbsolutePath(input.pin.registration, 'permission proposal registration');
  const scopeHash = scopeHashFor(binding, capability, scope);
  const ownedBlockHashes: OwnedBlockHashes = {
    agents: input.ownedBlockHashes.agents, claude: input.ownedBlockHashes.claude,
    configIgnore: input.ownedBlockHashes.configIgnore, codexConfig: input.ownedBlockHashes.codexConfig,
  };

  const rawSteps = input.edits.map((edit): CheckoutStep => {
    if (edit.after !== null && !Buffer.isBuffer(edit.after)) proposalError('checkout edit after image must be a Buffer or null');
    return { subject: edit.subject, path: edit.path, beforeHash: edit.beforeHash,
      afterHash: edit.after === null ? null : sha256(edit.after) };
  });
  const intent = parseCheckoutIntentInput({ generation: generationPlan.generation, steps: rawSteps, ownedBlockHashes });
  const observed = checkedObserved(input.observed, intent.steps);
  const targets = checkedSelection(input.options.targets, TARGETS, 'target', false);
  const hosts = checkedSelection(input.options.hosts, INSTALL_HOSTS, 'host', true);
  if (input.options.superpowers !== null && input.options.superpowers !== 'yes' && input.options.superpowers !== 'no') {
    proposalError('invalid superpowers option');
  }

  const descriptor = {
    schemaVersion: 1,
    binding,
    root,
    expectedRevision,
    capability: {
      version: capability.version, digest: capability.digest, reviewers: capability.reviewers,
    },
    scope: {
      consumerScope: scope.consumerScope, setupPolicy: scope.setupPolicy, nodeExecutable: scope.nodeExecutable, scopeHash,
    },
    packagePin: {
      version: capability.version, digest: capability.digest, generationPlan,
      nodeExecutable, entrypoint, registration,
    },
    ownedBlockHashes: intent.ownedBlockHashes,
    options: { targets, hosts, superpowers: input.options.superpowers },
    steps: intent.steps,
    observed,
  };
  const bytes = Buffer.from(`${JSON.stringify(descriptor)}\n`);
  return { bytes, sha256: sha256(bytes), steps: intent.steps.map(step => ({ ...step })) };
}

export function matchesPermissionProposal(saved: Buffer, expectedHash: string, current: PermissionProposal): boolean {
  return Buffer.isBuffer(saved) && HASH.test(expectedHash) && HASH.test(current.sha256)
    && sha256(saved) === expectedHash && sha256(current.bytes) === current.sha256
    && current.sha256 === expectedHash && saved.equals(current.bytes);
}

/**
 * Extract the sole value an apply invocation may reuse from a saved proposal.
 * This is intentionally not a proposal deserializer: the caller must rebuild
 * the complete proposal from current state and compare its bytes before use.
 */
export function permissionProposalGenerationHint(bytes: Buffer, expectedHash: string): string | null {
  if (!Buffer.isBuffer(bytes) || bytes.length > 1024 * 1024) return null;
  if (!HASH.test(expectedHash) || sha256(bytes) !== expectedHash) return null;

  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || !Object.hasOwn(value, 'schemaVersion') || (value as Record<string, unknown>).schemaVersion !== 1
    || !Object.hasOwn(value, 'packagePin')) return null;
  const packagePin = (value as Record<string, unknown>).packagePin;
  if (typeof packagePin !== 'object' || packagePin === null || Array.isArray(packagePin)
    || !Object.hasOwn(packagePin, 'generationPlan')) return null;
  const generationPlan = (packagePin as Record<string, unknown>).generationPlan;
  if (typeof generationPlan !== 'object' || generationPlan === null || Array.isArray(generationPlan)
    || !Object.hasOwn(generationPlan, 'generation')) return null;
  const generation = (generationPlan as Record<string, unknown>).generation;
  return typeof generation === 'string' && UUID_V4.test(generation) ? generation : null;
}
