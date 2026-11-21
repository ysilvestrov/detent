import { join } from 'node:path';
import { parseRegistrationFields, protectedAbsolutePath, type Capability, type ProjectRegistration, type RuntimeIdentity } from '../mcp/registration.js';
import { sha256 } from './contract.js';

export type CodexHost = 'codex-cli' | 'codex-desktop';
type GitCommonIdentity = { dev: string; ino: string };
export type ProjectBinding = Pick<ProjectRegistration, 'mainRoot' | 'gitCommonDir' | 'gitExecutable'> & { gitCommonIdentity: GitCommonIdentity };
export type Scope = { hosts: CodexHost[]; nodeExecutable: string };
export type ConsentSource = 'interactive-user' | 'native-host-approval';
export type ScopeRecord = RuntimeIdentity & Scope & { scopeHash: string; source: ConsentSource };
export type ProtectedRecord = Omit<ProjectRegistration, 'schemaVersion'> & ProjectBinding & {
  schemaVersion: 2; scopes: ScopeRecord[]; cleanupPending: string[]; revokedAt: number | null;
};

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const lockPathKey = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path;
const runtimeKey = ({ version, digest }: RuntimeIdentity): string => `${version}/${digest}`;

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
  if (!Array.isArray(value.hosts) || value.hosts.length === 0
    || value.hosts.some(host => host !== 'codex-cli' && host !== 'codex-desktop')
    || new Set(value.hosts).size !== value.hosts.length) throw new Error('invalid protected scope hosts');
  return { hosts: [...value.hosts] as CodexHost[], nodeExecutable: protectedAbsolutePath(value.nodeExecutable, 'Node executable') };
}

export function scopeHashFor(binding: ProjectBinding, capability: Capability, scope: Scope): string {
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
    .map(({ id, executable, model }) => [id, executable, model ?? null]);
  // Consent covers cross_review/approve, verified worktrees, committed inputs
  // and the authorized reviewer CLI. New rights need a new tag.
  return sha256(JSON.stringify([
    'detent-cross-review-scope-v2', projectId, binding.mainRoot, binding.gitCommonDir, [dev, ino], binding.gitExecutable, checkedScope.nodeExecutable,
    checkedCapability.version, checkedCapability.digest, [...checkedScope.hosts].sort(), reviewers,
  ]));
}

export function parseProtectedRecord(value: unknown): ProtectedRecord {
  if (!object(value)) throw new Error('invalid protected record');
  exactKeys(value, ['schemaVersion', 'projectId', 'revision', 'enabled', 'mainRoot', 'gitCommonDir', 'gitCommonIdentity', 'gitExecutable', 'capabilities', 'worktrees', 'scopes', 'cleanupPending', 'revokedAt'], 'record');
  if (value.schemaVersion !== 2) throw new Error('invalid protected schema version');
  const registration = { ...parseRegistrationFields(value, true), gitCommonIdentity: parseGitCommonIdentity(value.gitCommonIdentity) };
  if (registration.projectId !== projectIdFor(registration)) throw new Error('invalid protected project identity');
  if (!Array.isArray(value.scopes) || !Array.isArray(value.cleanupPending)) throw new Error('invalid protected scope or cleanup entries');
  const scopes = value.scopes.map((entry): ScopeRecord => {
    if (!object(entry)) throw new Error('invalid protected scope');
    exactKeys(entry, ['version', 'digest', 'hosts', 'nodeExecutable', 'scopeHash', 'source'], 'scope');
    const capability = registration.capabilities.find(item => item.version === entry.version && item.digest === entry.digest);
    if (!capability) throw new Error('protected scope has no matching capability');
    const scope = parseScope(entry);
    if (entry.source !== 'interactive-user' && entry.source !== 'native-host-approval') throw new Error('invalid protected scope source');
    if (entry.scopeHash !== scopeHashFor(registration, capability, scope)) throw new Error('invalid protected scope hash');
    return { version: capability.version, digest: capability.digest, ...scope, scopeHash: entry.scopeHash as string, source: entry.source };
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
  return { ...registration, schemaVersion: 2, scopes, cleanupPending, revokedAt: value.revokedAt as number | null };
}
