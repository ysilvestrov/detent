import { realpathSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { safeComponent } from '../runtime/contract.js';
import type { ProtectedRecord } from '../runtime/project-record.js';
import { absolutePath, canonicalGitPath, canonicalWorktreeList, checkedNativePath, checkMainCheckout, checkWorktreeMetadata, commonMetadataIdentity, protectedAbsolutePath } from './git-metadata.js';
import { execGitFile } from './git-process.js';

export { protectedAbsolutePath } from './git-metadata.js';

export type ReviewerId = 'claude';
export interface Reviewer { id: ReviewerId; executable: string; model?: string }
export interface Capability { version: string; digest: string; reviewers: Reviewer[] }
interface ProtectedReviewer extends Reviewer { provider: 'anthropic'; model: 'claude-haiku-5-5' }
export interface ProtectedCapability extends Capability { reviewers: ProtectedReviewer[] }
export interface RegisteredWorktree { root: string; configPath: string; version: string; digest: string; state: 'pending' | 'active' }
export interface ProjectRegistration {
  schemaVersion: 1;
  projectId: string;
  revision: number;
  enabled: boolean;
  mainRoot: string;
  gitCommonDir: string;
  gitExecutable: string;
  capabilities: Capability[];
  worktrees: RegisteredWorktree[];
}
export interface RuntimeIdentity { version: string; digest: string }
export interface Admission { registration: ProjectRegistration | ProtectedRecord; capability: Capability; root: string; gitExecutable: string }
export interface AdmissionOptions { signal?: AbortSignal; deadline?: number }
function remaining(options: AdmissionOptions): number | undefined {
  if (options.signal?.aborted) throw new Error('admission was aborted');
  if (options.deadline === undefined) return undefined;
  const left = options.deadline - Date.now();
  if (left <= 0) throw new Error('review deadline expired during admission');
  return left;
}

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?(?:\+[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/;
const HASH = /^[a-f0-9]{64}$/;
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
type RegistrationFields = Omit<ProjectRegistration, 'schemaVersion'>;
type ProtectedRegistrationFields = Omit<RegistrationFields, 'capabilities'> & { capabilities: ProtectedCapability[] };

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error(`invalid registration ${label}: unknown field`);
  if (keys.some((key) => !(key in value))) throw new Error(`invalid registration ${label}: missing field`);
}

function identityFields(value: Record<string, unknown>, label: string): void {
  if (typeof value.version !== 'string' || !VERSION.test(value.version)) throw new Error(`invalid registration ${label} version`);
  if (typeof value.digest !== 'string' || !HASH.test(value.digest)) throw new Error(`invalid registration ${label} digest`);
}

export function parseRegistration(value: unknown): ProjectRegistration {
  if (!object(value)) throw new Error('invalid registration object');
  exactKeys(value, ['schemaVersion', 'projectId', 'revision', 'enabled', 'mainRoot', 'gitCommonDir', 'gitExecutable', 'capabilities', 'worktrees'], 'record');
  if (value.schemaVersion !== 1) throw new Error('invalid registration identity');
  return { schemaVersion: 1, ...parseRegistrationFields(value) };
}

export function parseRegistrationFields(value: Record<string, unknown>, protectedPaths: true): ProtectedRegistrationFields;
export function parseRegistrationFields(value: Record<string, unknown>): RegistrationFields;
export function parseRegistrationFields(value: Record<string, unknown>, protectedPaths = false): RegistrationFields {
  if (typeof value.projectId !== 'string' || !safeComponent(value.projectId)
    || !Number.isSafeInteger(value.revision) || (value.revision as number) < 1 || typeof value.enabled !== 'boolean') throw new Error('invalid registration identity');
  const parsePath = protectedPaths ? protectedAbsolutePath : absolutePath;
  const mainRoot = parsePath(value.mainRoot, 'mainRoot');
  const gitCommonDir = parsePath(value.gitCommonDir, 'gitCommonDir');
  const gitExecutable = parsePath(value.gitExecutable, 'gitExecutable');
  if (!Array.isArray(value.capabilities) || !Array.isArray(value.worktrees)) throw new Error('invalid registration entries');

  const capabilities = value.capabilities.map((entry): Capability => {
    if (!object(entry)) throw new Error('invalid registration capability');
    exactKeys(entry, ['version', 'digest', 'reviewers'], 'capability');
    identityFields(entry, 'capability');
    if (!Array.isArray(entry.reviewers) || entry.reviewers.length === 0) throw new Error('invalid registration reviewers');
    const reviewers = entry.reviewers.map((reviewer): Reviewer | ProtectedReviewer => {
      if (!object(reviewer)) throw new Error('invalid registration reviewer');
      if (protectedPaths) {
        if (reviewer.provider !== 'anthropic') throw new Error('unsupported protected registration reviewer provider');
        if (reviewer.id !== 'claude') throw new Error('unsupported protected registration reviewer ID');
        if (reviewer.model !== 'claude-haiku-5-5') throw new Error('unsupported protected registration reviewer model');
        exactKeys(reviewer, ['provider', 'id', 'executable', 'model'], 'protected reviewer');
        return { provider: reviewer.provider, id: reviewer.id, executable: parsePath(reviewer.executable, 'reviewer executable'), model: reviewer.model };
      }
      if (reviewer.model === undefined) exactKeys(reviewer, ['id', 'executable'], 'reviewer');
      else exactKeys(reviewer, ['id', 'executable', 'model'], 'reviewer');
      if (reviewer.id !== 'claude' || (reviewer.model !== undefined && (typeof reviewer.model !== 'string' || reviewer.model.length === 0))) throw new Error('invalid registration reviewer');
      return { id: 'claude', executable: parsePath(reviewer.executable, 'reviewer executable'), ...(reviewer.model === undefined ? {} : { model: reviewer.model as string }) };
    });
    if (new Set(reviewers.map((reviewer) => reviewer.id)).size !== reviewers.length) throw new Error('duplicate registration reviewer');
    return { version: entry.version as string, digest: entry.digest as string, reviewers };
  });
  const capabilityKeys = capabilities.map(({ version, digest }) => `${version}/${digest}`);
  if (new Set(capabilityKeys).size !== capabilityKeys.length) throw new Error('duplicate or conflicting registration capability');

  const worktrees = value.worktrees.map((entry): RegisteredWorktree => {
    if (!object(entry)) throw new Error('invalid registration worktree');
    exactKeys(entry, ['root', 'configPath', 'version', 'digest', 'state'], 'worktree');
    identityFields(entry, 'worktree');
    const root = parsePath(entry.root, 'worktree root');
    const configPath = parsePath(entry.configPath, 'worktree config');
    if (configPath !== join(root, '.codex', 'config.toml') || (entry.state !== 'pending' && entry.state !== 'active')) throw new Error('invalid registration worktree config or state');
    return { root, configPath, version: entry.version as string, digest: entry.digest as string, state: entry.state };
  });
  const roots = worktrees.map(({ root }) => protectedPaths ? root : pathKey(root));
  if (new Set(roots).size !== roots.length || !roots.includes(protectedPaths ? mainRoot : pathKey(mainRoot))) throw new Error('duplicate worktree or missing main root registration');
  for (const worktree of worktrees) {
    if (!capabilities.some((capability) => capability.version === worktree.version && capability.digest === worktree.digest)) throw new Error('worktree has no matching capability');
  }
  return { projectId: value.projectId, revision: value.revision as number, enabled: value.enabled, mainRoot, gitCommonDir, gitExecutable, capabilities, worktrees };
}

const windows = process.platform === 'win32';
const pathKey = (path: string): string => windows ? path.toLowerCase() : path;
function contains(parent: string, path: string): boolean {
  const child = relative(parent, path);
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}
function outsideWorktrees(path: string, worktrees: readonly RegisteredWorktree[], label: string): void {
  if (worktrees.some(({ root }) => contains(root, path))) throw new Error(`${label} is inside a registered worktree`);
}

export function gitEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
    ...(process.env.WINDIR === undefined ? {} : { WINDIR: process.env.WINDIR }),
    ...(process.env.TEMP === undefined ? {} : { TEMP: process.env.TEMP }),
    ...(process.env.TMP === undefined ? {} : { TMP: process.env.TMP }),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_COUNT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_ALLOW_PROTOCOL: '',
  };
}

async function git(cwd: string, executable: string, args: string[], options: AdmissionOptions): Promise<Buffer> {
  const env = gitEnvironment();
  const stdout = await execGitFile(executable, ['-c', 'protocol.allow=never', ...args], { cwd, env, maxBuffer: 1024 * 1024, signal: options.signal, timeout: remaining(options) });
  remaining(options);
  return stdout;
}

async function checkedExecutable(path: string, label: string, protectedPaths: boolean): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1
    || (protectedPaths ? realpathSync.native(path) !== path : pathKey(await realpath(path)) !== pathKey(path))) {
    throw new Error(`${label} must be a canonical regular file without links`);
  }
  return path;
}

async function manualGitPath(git: (cwd: string, args: string[]) => Promise<Buffer>, cwd: string, arg: string): Promise<string> {
  const raw = (await git(cwd, ['rev-parse', arg])).toString('utf8').trim();
  return realpath(isAbsolute(raw) ? raw : resolve(cwd, raw));
}

async function assertCommonIdentity(registration: ProtectedRecord): Promise<void> {
  const { dev, ino } = await commonMetadataIdentity(registration.gitCommonDir);
  if (dev !== registration.gitCommonIdentity.dev || ino !== registration.gitCommonIdentity.ino) {
    throw new Error('Git common directory metadata identity mismatch');
  }
}

async function checkManualCheckout(git: (cwd: string, args: string[]) => Promise<Buffer>, root: string, registration: ProjectRegistration): Promise<void> {
  const main = registration.mainRoot;
  const mainRoot = await manualGitPath(git, main, '--show-toplevel');
  const mainGitDir = await manualGitPath(git, main, '--absolute-git-dir');
  const mainCommon = await manualGitPath(git, main, '--git-common-dir');
  if (pathKey(mainRoot) !== pathKey(main) || pathKey(mainGitDir) !== pathKey(mainCommon)
    || pathKey(mainCommon) !== pathKey(registration.gitCommonDir)) throw new Error('registered main checkout identity mismatch');
  const mainDotGit = join(main, '.git');
  const mainDotGitStat = await lstat(mainDotGit);
  let primaryWorktreeEntry: string;
  if (mainDotGitStat.isDirectory() && !mainDotGitStat.isSymbolicLink()) {
    if (pathKey(await realpath(mainDotGit)) !== pathKey(mainCommon)) throw new Error('main .git directory differs from registered common-dir');
    primaryWorktreeEntry = main;
  } else if (mainDotGitStat.isFile() && mainDotGitStat.nlink === 1 && pathKey(await realpath(mainDotGit)) === pathKey(mainDotGit)) {
    primaryWorktreeEntry = mainCommon;
  } else {
    throw new Error('main .git must be a canonical directory or regular separate-git-dir file');
  }
  const metadataRoot = await manualGitPath(git, root, '--show-toplevel');
  const gitDir = await manualGitPath(git, root, '--absolute-git-dir');
  const common = await manualGitPath(git, root, '--git-common-dir');
  if (pathKey(metadataRoot) !== pathKey(root) || pathKey(common) !== pathKey(mainCommon)
    || (pathKey(root) === pathKey(main) ? pathKey(gitDir) !== pathKey(common) : pathKey(gitDir) === pathKey(common))) throw new Error('Git identity or active worktree registration mismatch');
  const listed = (await git(root, ['worktree', 'list', '--porcelain', '-z'])).toString('utf8').trim()
    .split('\0').filter((field) => field.startsWith('worktree ')).map((field) => resolve(field.slice('worktree '.length)));
  if (pathKey(listed[0] ?? '') !== pathKey(primaryWorktreeEntry)
    || (pathKey(root) !== pathKey(main) && !listed.some((path) => pathKey(path) === pathKey(root)))) throw new Error('Git worktree membership differs from registration');
}

export async function readAdmission(registrationPath: string, cwd: string, identity: RuntimeIdentity, options: AdmissionOptions = {}): Promise<Admission> {
  remaining(options);
  const sourcePath = resolve(registrationPath);
  const sourceStat = await lstat(sourcePath);
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile() || sourceStat.nlink !== 1 || pathKey(await realpath(sourcePath)) !== pathKey(sourcePath)) throw new Error('registration source must be a canonical regular file without symlink or hard-link aliases');
  const snapshot: unknown = JSON.parse(await readFile(sourcePath, 'utf8') as string);
  let registration: Admission['registration'];
  if (object(snapshot) && snapshot.schemaVersion === 2) {
    const { parseProtectedRecord } = await import('../runtime/project-record.js');
    remaining(options);
    checkedNativePath(registrationPath, 'registration source');
    registration = parseProtectedRecord(snapshot);
  } else {
    registration = parseRegistration(snapshot);
  }
  if (!registration.enabled) throw new Error('registration is disabled');
  if (!VERSION.test(identity.version) || !HASH.test(identity.digest)) throw new Error('invalid runtime identity');
  const capability = registration.capabilities.find((item) => item.version === identity.version && item.digest === identity.digest);
  if (!capability) throw new Error('runtime identity has no matching capability');
  const protectedPaths = registration.schemaVersion === 2;
  const key = protectedPaths ? (path: string) => path : pathKey;
  let root: string;
  if (protectedPaths) {
    root = checkedNativePath(cwd, 'cwd');
  } else {
    try { root = await realpath(resolve(cwd)); } catch { throw new Error('cwd must be an existing canonical worktree root'); }
    if (pathKey(root) !== pathKey(resolve(cwd))) throw new Error('cwd must be a canonical worktree root');
    root = resolve(cwd);
  }
  const worktree = registration.worktrees.find((item) => key(item.root) === key(root));
  if (!worktree || worktree.state !== 'active') throw new Error('cwd is not an active registered worktree');
  if (worktree.version !== identity.version || worktree.digest !== identity.digest) throw new Error('runtime identity is not admitted for this worktree');
  if (registration.schemaVersion === 2) {
    const { CURRENT_SETUP_POLICY } = await import('../runtime/project-record.js');
    const scope = registration.scopes.find((item) => item.version === identity.version && item.digest === identity.digest);
    if (!scope) throw new Error('runtime identity has no approved project scope');
    if (scope.setupPolicy !== CURRENT_SETUP_POLICY) throw new Error('unsupported current setup policy');
    if (realpathSync.native(process.execPath) !== scope.nodeExecutable) throw new Error('running Node executable differs from the approved project scope');
    await checkedExecutable(scope.nodeExecutable, 'Node executable', true);
    await assertCommonIdentity(registration);
  }
  const canonicalGit = await checkedExecutable(registration.gitExecutable, 'Git executable', protectedPaths);
  for (const worktree of registration.worktrees) {
    outsideWorktrees(sourcePath, [worktree], 'registration source');
    outsideWorktrees(canonicalGit, [worktree], 'Git executable');
    for (const item of registration.capabilities) for (const reviewer of item.reviewers) {
      outsideWorktrees(reviewer.executable, [worktree], 'reviewer executable');
    }
  }
  for (const reviewer of capability.reviewers) await checkedExecutable(reviewer.executable, 'reviewer executable', protectedPaths);
  const readGit = (directory: string, args: string[]) => git(directory, canonicalGit, args, options);
  if (registration.schemaVersion === 2) {
    const { mainRoot, gitCommonDir } = registration;
    await checkMainCheckout(readGit, mainRoot, gitCommonDir);
    const metadataRoot = await canonicalGitPath(readGit, root, '--show-toplevel');
    const gitDir = await canonicalGitPath(readGit, root, '--absolute-git-dir');
    const common = await canonicalGitPath(readGit, root, '--git-common-dir');
    if (metadataRoot !== root || common !== gitCommonDir) throw new Error('Git identity or active worktree registration mismatch');
    const listed = await canonicalWorktreeList(readGit, root);
    await checkWorktreeMetadata(root, mainRoot, gitDir, common, listed, options.signal);
    await assertCommonIdentity(registration);
  } else {
    await checkManualCheckout(readGit, root, registration);
  }
  remaining(options);
  return { registration, capability, root, gitExecutable: canonicalGit };
}
