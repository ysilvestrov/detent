import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { protectedAbsolutePath, type RuntimeIdentity } from '../mcp/registration.js';
import { makeContract, parseRegistry, runtimeKey, sha256, validateContract, type RuntimeContract, type RuntimeRegistry, type RuntimeSnapshot } from './contract.js';
import { protectedPath, withProtectedLock, type Locked } from './protected-lock.js';

interface RuntimeLayout {
  registry: string;
  generationBase: string;
}

const PROJECT_LAYOUT: RuntimeLayout = {
  registry: '.detent/local/runtime.json',
  generationBase: '.detent/runtime',
};
const PROJECT_LOCK = '.detent/install.lock';
const PROTECTED_LAYOUT: RuntimeLayout = { registry: 'packages/registry.json', generationBase: 'packages' };
const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
// The exact verifier must validate this contract component before it can read the inventory.
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?(?:\+[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
type PathCheck = (rel: string) => string;
// A missing protected root/ancestor is a guard failure, never corrupt package bytes.
class ProtectedGuardError extends Error {}
function protectedPaths(root: string): PathCheck {
  return rel => {
    try { return protectedPath(root, process.platform === 'win32' ? rel.replaceAll('\\', '/') : rel); }
    catch (error) { throw new ProtectedGuardError(String(error), { cause: error }); }
  };
}

// Resolve from the project root without following a linked ancestor or a hard-linked file.
export function checkedPath(root: string, rel: string): string {
  const base = realpathSync(root);
  const full = resolve(base, rel);
  const inside = relative(base, full);
  if (isAbsolute(inside) || inside === '..' || inside.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) throw new Error('runtime path outside project');
  let current = base;
  for (const part of inside.split(/[\\/]/).filter(Boolean)) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) throw new Error(`runtime symbolic link: ${current}`);
      if (stat.isFile() && stat.nlink !== 1) throw new Error(`runtime hard link: ${current}`);
    } catch (error) { if (!missing(error)) throw error; }
  }
  return full;
}

function registry(layout: RuntimeLayout, pathCheck: PathCheck): { state: RuntimeRegistry; bytes: Buffer | null } {
  const bytes = readOptionalFile(pathCheck(layout.registry));
  return { state: bytes === null ? { schemaVersion: 1, entries: {} } : parseRegistry(bytes.toString('utf8')), bytes };
}

function readOptionalFile(path: string): Buffer | null {
  try { return readFileSync(path); }
  catch (error) { if (missing(error)) return null; throw error; }
}

function assertRegistryUnchanged(path: string, previous: Buffer | null): void {
  const current = readOptionalFile(path);
  if (previous === null ? current !== null : current === null || !previous.equals(current)) {
    throw new Error('protected runtime registry changed');
  }
}

function walkCopy(pathCheck: PathCheck, rel: string, visitFile: (key: string, path: string) => void,
  missingFile: (error: unknown) => void = error => { throw error; }): void {
  const walk = (prefix: string): void => {
    const directory = pathCheck(join(rel, prefix));
    for (const name of readdirSync(directory).sort()) {
      const key = prefix ? `${prefix}/${name}` : name;
      const file = pathCheck(join(rel, key));
      try {
        const stat = lstatSync(file);
        if (stat.isDirectory()) walk(key);
        else if (stat.isFile()) visitFile(key, file);
        else throw new Error(`unsupported runtime file: ${key}`);
      } catch (error) {
        if (!missing(error)) throw error;
        missingFile(error);
      }
    }
  };
  walk('');
}

function checkCopy(pathCheck: PathCheck, rel: string, contract: RuntimeContract, inspectBeforeRepair = false): string {
  const path = pathCheck(rel);
  const seen: string[] = [];
  let corruption: unknown;
  const damaged = (error: unknown): void => {
    if (!inspectBeforeRepair) throw error;
    corruption ??= error;
  };
  walkCopy(pathCheck, rel, (key, file) => {
    if (sha256(readFileSync(file)) !== contract.files[key]) damaged(new Error(`runtime hash mismatch: ${key}; reinstall to repair`));
    seen.push(key);
  }, damaged);
  if (corruption) throw corruption;
  if (JSON.stringify(seen.sort()) !== JSON.stringify(Object.keys(contract.files).sort())) throw new Error('runtime inventory mismatch; reinstall to repair');
  return path;
}

function healthyCopy(pathCheck: PathCheck, rel: string, contract: RuntimeContract, protectedStore: boolean): boolean {
  try { checkCopy(pathCheck, rel, contract, protectedStore); return true; }
  catch (error) {
    // Only package corruption is repairable in protected storage; guards and I/O fail closed.
    if (protectedStore) {
      if (error instanceof ProtectedGuardError
        || (!missing(error) && !/^Error: runtime (hash mismatch|inventory mismatch)/.test(String(error)))) throw error;
    } else if (/symbolic link|hard link|outside project/.test(String(error))) throw error;
    return false;
  }
}

export function verifyRuntime(root: string, input: RuntimeContract): string | null {
  return verifyRuntimeAtLayout(PROJECT_LAYOUT, input, rel => checkedPath(root, rel));
}

export function verifyProtectedRuntime(dataRoot: string, input: RuntimeContract): string | null {
  return verifyRuntimeAtLayout(PROTECTED_LAYOUT, input, protectedPaths(dataRoot));
}

function verifyRuntimeAtLayout(layout: RuntimeLayout, input: RuntimeContract, pathCheck: PathCheck): string | null {
  const contract = validateContract(input);
  const entry = registry(layout, pathCheck).state.entries[runtimeKey(contract)];
  if (!entry) return null;
  return checkCopy(pathCheck, `${layout.generationBase}/${runtimeKey(contract)}/${entry.generation}`, contract);
}

export type ProtectedGenerationPlan = { kind: 'reuse' | 'publish'; previousGeneration: string | null; generation: string };

function checkedGeneration(generation: string): string {
  if (typeof generation !== 'string' || !UUID_V4.test(generation)) throw new Error('invalid protected runtime generation UUID');
  return generation;
}

function dataRootExists(dataRoot: string): boolean {
  protectedAbsolutePath(dataRoot, 'data root');
  for (let path = dataRoot; ; path = dirname(path)) {
    let stat;
    try { stat = lstatSync(path); }
    catch (error) { if (missing(error) && dirname(path) !== path) continue; throw error; }
    if (!stat.isDirectory() || realpathSync.native(path) !== path) throw new Error('protected data root and ancestors must be native canonical directories');
    return path === dataRoot;
  }
}

export function planProtectedGeneration(dataRoot: string, input: RuntimeContract): ProtectedGenerationPlan {
  const contract = validateContract(input);
  if (!dataRootExists(dataRoot)) return { kind: 'publish', previousGeneration: null, generation: randomUUID() };
  const pathCheck = protectedPaths(dataRoot);
  const key = runtimeKey(contract);
  const old = registry(PROTECTED_LAYOUT, pathCheck).state.entries[key];
  const previousGeneration = old ? checkedGeneration(old.generation) : null;
  if (previousGeneration !== null && healthyCopy(pathCheck, `${PROTECTED_LAYOUT.generationBase}/${key}/${previousGeneration}`, contract, true)) {
    return { kind: 'reuse', previousGeneration, generation: previousGeneration };
  }
  return { kind: 'publish', previousGeneration, generation: randomUUID() };
}

function verifyPackageIdentity(bytes: Buffer, version: string): void {
  const pkg = JSON.parse(bytes.toString('utf8')) as { name?: unknown; version?: unknown } | null;
  if (pkg?.name !== '@ysilvestrov/detent' || pkg.version !== version) throw new Error('runtime package identity differs from its pin');
}

export function verifyProtectedGeneration(dataRoot: string, identity: RuntimeIdentity, generation: string): string {
  checkedGeneration(generation);
  if (typeof identity.version !== 'string' || !VERSION.test(identity.version)
    || typeof identity.digest !== 'string' || !/^[a-f0-9]{64}$/.test(identity.digest)) {
    throw new Error('invalid protected runtime identity');
  }
  const pathCheck = protectedPaths(dataRoot);
  const rel = `${PROTECTED_LAYOUT.generationBase}/${runtimeKey(identity)}/${generation}`;
  const directory = pathCheck(rel);
  const files: Record<string, string> = Object.create(null);
  let packageBytes: Buffer | undefined;
  walkCopy(pathCheck, rel, (key, path) => {
    const bytes = readFileSync(path);
    files[key] = sha256(bytes);
    if (key === 'package.json') packageBytes = bytes;
  });
  validateContract({ version: identity.version, digest: identity.digest, files });
  verifyPackageIdentity(packageBytes as Buffer, identity.version);
  return directory;
}

export interface RuntimeStore {
  publish(snapshot: RuntimeSnapshot): { generation: string; reused: boolean };
}
export interface ProtectedRuntimeStore extends RuntimeStore {
  publishPlanned(snapshot: RuntimeSnapshot, plan: ProtectedGenerationPlan): { generation: string; reused: boolean };
}

// The callback owns the lock for the whole install transaction, including its future skill writes.
export function withRuntimeLock<T>(root: string, action: (store: RuntimeStore) => T): T {
  return withRuntimeLockAtLayout(root, PROJECT_LAYOUT, action);
}

export function withProtectedPackageLock<T>(dataRoot: string,
  action: (store: ProtectedRuntimeStore) => T | Promise<T>): Promise<Locked<T>> {
  return withProtectedLock(dataRoot, { kind: 'packages' }, lease => {
    const publish = runtimePublisher(PROTECTED_LAYOUT, protectedPaths(dataRoot), () => lease.assertOwned(), true);
    return action({
      publish: snapshot => publish(snapshot),
      publishPlanned: (snapshot, plan) => {
        checkedGeneration(plan.generation);
        if (plan.previousGeneration !== null) checkedGeneration(plan.previousGeneration);
        if ((plan.kind !== 'reuse' && plan.kind !== 'publish')
          || (plan.kind === 'reuse') !== (plan.generation === plan.previousGeneration)) {
          throw new Error('invalid protected runtime generation plan');
        }
        return publish(snapshot, plan);
      },
    });
  });
}

function runtimePublisher(layout: RuntimeLayout, pathCheck: PathCheck, assertActive: () => void, protectedStore = false) {
  const mutationPath = (rel: string): string => {
    if (protectedStore) assertActive();
    return pathCheck(rel);
  };
  return (snapshot: RuntimeSnapshot, plan?: ProtectedGenerationPlan): { generation: string; reused: boolean } => {
    assertActive();
    const contract = validateContract(snapshot.contract);
    if (makeContract(contract.version, snapshot.contents).digest !== contract.digest) throw new Error('runtime snapshot bytes differ from contract');
    if (plan) verifyPackageIdentity(snapshot.contents['package.json'] as Buffer, contract.version);
    const { state, bytes: previous } = registry(layout, pathCheck);
    const key = runtimeKey(contract);
    const old = state.entries[key];
    if (plan && (old?.generation ?? null) !== plan.previousGeneration) throw new Error('protected runtime selected generation changed');
    const prefix = `${layout.generationBase}/${key}`;
    if (old && healthyCopy(pathCheck, `${prefix}/${old.generation}`, contract, protectedStore)) {
      if (plan?.kind === 'publish') throw new Error('selected protected runtime no longer needs repair');
      if (plan) {
        assertRegistryUnchanged(pathCheck(layout.registry), previous);
        assertActive();
      }
      return { generation: old.generation, reused: true };
    }
    if (plan?.kind === 'reuse') throw new Error('selected protected runtime requires repair');
    const generation = plan?.generation ?? randomUUID();
    const rel = `${prefix}/${generation}`;
    const directory = mutationPath(rel);
    if (plan) {
      try { lstatSync(directory); throw new Error('protected runtime generation candidate already exists'); }
      catch (error) { if (!missing(error)) throw error; }
      mkdirSync(mutationPath(prefix), { recursive: true });
      mkdirSync(mutationPath(rel));
    } else mkdirSync(directory, { recursive: true });
    for (const [name, bytes] of Object.entries(snapshot.contents)) {
      const fileRel = join(rel, name);
      const target = mutationPath(fileRel);
      mkdirSync(dirname(target), { recursive: true });
      if (protectedStore) mutationPath(fileRel);
      writeFileSync(target, bytes, { flag: 'wx' });
    }
    checkCopy(pathCheck, rel, contract);
    state.entries[key] = { generation };
    const destination = mutationPath(layout.registry);
    mkdirSync(dirname(destination), { recursive: true });
    const temporaryRel = `${layout.registry}.${randomUUID()}.tmp`;
    const temporary = mutationPath(temporaryRel);
    const next = JSON.stringify(state, null, 2) + '\n';
    writeFileSync(temporary, next, { flag: 'wx' });
    if (protectedStore) {
      // Finish the full inventory scan before the final registry byte comparisons.
      checkCopy(pathCheck, rel, contract);
      const source = mutationPath(temporaryRel);
      const target = pathCheck(layout.registry);
      if (sha256(readFileSync(source)) !== sha256(next)) throw new Error('protected registry temporary changed');
      assertRegistryUnchanged(target, previous);
      // Recheck both rename paths and the lease at the publication boundary.
      const guardedSource = pathCheck(temporaryRel);
      const guardedTarget = pathCheck(layout.registry);
      assertActive();
      renameSync(guardedSource, guardedTarget);
    } else renameSync(temporary, destination);
    return { generation, reused: false };
  };
}

function withRuntimeLockAtLayout<T>(root: string, layout: RuntimeLayout, action: (store: RuntimeStore) => T): T {
  const lock = checkedPath(root, PROJECT_LOCK);
  mkdirSync(dirname(lock), { recursive: true });
  let fd: number;
  try { fd = openSync(lock, 'wx'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`runtime install locked: ${readFileSync(lock, 'utf8')}`);
    throw error;
  }
  const owner = JSON.stringify({ pid: process.pid, token: randomUUID() });
  let active = true;
  try {
    writeFileSync(fd, owner);
    closeSync(fd);
    const publish = runtimePublisher(layout, rel => checkedPath(root, rel), () => {
      if (!active) throw new Error('runtime store used after lock release');
    });
    return action({ publish: snapshot => publish(snapshot) });
  } finally {
    active = false;
    // An altered lock is not ours to remove. Leave it for explicit recovery.
    if (readFileSync(checkedPath(root, PROJECT_LOCK), 'utf8') === owner) unlinkSync(lock);
  }
}
