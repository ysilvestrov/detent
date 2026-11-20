import { isAbsolute, normalize } from 'node:path';
import { parseRegistration, type Capability, type ProjectRegistration, type RuntimeIdentity } from '../mcp/registration.js';
import { sha256 } from './contract.js';

export type CodexHost = 'codex-cli' | 'codex-desktop';
export type ProjectBinding = Pick<ProjectRegistration, 'mainRoot' | 'gitCommonDir' | 'gitExecutable'>;
export type Scope = { hosts: CodexHost[]; nodeExecutable: string };
export type ConsentSource = 'interactive-user' | 'native-host-approval';
export type ScopeRecord = RuntimeIdentity & Scope & { scopeHash: string; source: ConsentSource };
export type ProtectedRecord = Omit<ProjectRegistration, 'schemaVersion'> & {
  schemaVersion: 2; scopes: ScopeRecord[]; cleanupPending: string[]; revokedAt: number | null;
};

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const pathKey = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path;
const runtimeKey = ({ version, digest }: RuntimeIdentity): string => `${version}/${digest}`;

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  if (Object.keys(value).some(key => !keys.includes(key)) || keys.some(key => !Object.hasOwn(value, key))) {
    throw new Error(`invalid protected ${label}: unknown or missing field`);
  }
}

// These codecs check spelling only. The installer must establish canonical filesystem
// identity and a trusted external approval channel before persisting a grant.
function absolutePath(value: unknown): string {
  if (typeof value !== 'string' || !isAbsolute(value) || normalize(value) !== value) {
    throw new Error('invalid protected path: expected canonical absolute path');
  }
  return value;
}

export function projectIdFor(binding: ProjectBinding): string {
  absolutePath(binding.gitExecutable);
  return sha256(JSON.stringify([pathKey(absolutePath(binding.mainRoot)), pathKey(absolutePath(binding.gitCommonDir))]));
}

function parseScope(value: Record<string, unknown>): Scope {
  if (!Array.isArray(value.hosts) || value.hosts.length === 0
    || value.hosts.some(host => host !== 'codex-cli' && host !== 'codex-desktop')
    || new Set(value.hosts).size !== value.hosts.length) throw new Error('invalid protected scope hosts');
  return { hosts: [...value.hosts] as CodexHost[], nodeExecutable: absolutePath(value.nodeExecutable) };
}

function projection(value: Record<string, unknown>): ProjectRegistration {
  return parseRegistration({
    schemaVersion: 1,
    projectId: value.projectId,
    revision: value.revision,
    enabled: value.enabled,
    mainRoot: value.mainRoot,
    gitCommonDir: value.gitCommonDir,
    gitExecutable: value.gitExecutable,
    capabilities: value.capabilities,
    worktrees: value.worktrees,
  });
}

export function scopeHashFor(binding: ProjectBinding, capability: Capability, scope: Scope): string {
  const projectId = projectIdFor(binding);
  const checkedScope = parseScope(scope);
  // Reuse the v1 capability codec without filesystem access or a second schema.
  const checkedCapability = parseRegistration({
    mainRoot: binding.mainRoot, gitCommonDir: binding.gitCommonDir, gitExecutable: binding.gitExecutable,
    schemaVersion: 1, projectId, revision: 1, enabled: true,
    capabilities: [capability],
    worktrees: [{ root: binding.mainRoot, configPath: normalize(`${binding.mainRoot}/.codex/config.toml`), version: capability.version, digest: capability.digest, state: 'pending' }],
  }).capabilities[0]!;
  const reviewers = [...checkedCapability.reviewers].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map(({ id, executable, model }) => [id, pathKey(executable), model ?? null]);
  // Version 1 fixes cross_review/approve, verified main/linked worktrees,
  // committed spec/code and the authorized reviewer CLI. New rights need a new tag.
  return sha256(JSON.stringify([
    'detent-cross-review-scope-v1', projectId, pathKey(binding.gitExecutable), pathKey(checkedScope.nodeExecutable),
    checkedCapability.version, checkedCapability.digest, [...checkedScope.hosts].sort(), reviewers,
  ]));
}

export function parseProtectedRecord(value: unknown): ProtectedRecord {
  if (!object(value)) throw new Error('invalid protected record');
  exactKeys(value, ['schemaVersion', 'projectId', 'revision', 'enabled', 'mainRoot', 'gitCommonDir', 'gitExecutable', 'capabilities', 'worktrees', 'scopes', 'cleanupPending', 'revokedAt'], 'record');
  if (value.schemaVersion !== 2) throw new Error('invalid protected schema version');
  const registration = projection(value);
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
  const inventory = new Set(registration.worktrees.map(({ root }) => pathKey(root)));
  const cleanupPending = value.cleanupPending.map(root => absolutePath(root));
  const cleanupKeys = cleanupPending.map(pathKey);
  if (new Set(cleanupKeys).size !== cleanupKeys.length || cleanupKeys.some(root => !inventory.has(root))) {
    throw new Error('invalid protected cleanup roots: duplicate or outside inventory');
  }
  if (value.revokedAt !== null && (!Number.isSafeInteger(value.revokedAt) || (value.revokedAt as number) < 1 || (value.revokedAt as number) > registration.revision)) {
    throw new Error('invalid protected revocation cutoff');
  }
  return { ...registration, schemaVersion: 2, scopes, cleanupPending, revokedAt: value.revokedAt as number | null };
}

export function parseProtectedAdmission(value: unknown): ProjectRegistration {
  return projection(parseProtectedRecord(value) as unknown as Record<string, unknown>);
}
