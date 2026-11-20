import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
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
  const path = pathCheck(layout.registry);
  try {
    const bytes = readFileSync(path);
    return { state: parseRegistry(bytes.toString('utf8')), bytes };
  }
  catch (error) {
    if (missing(error)) return { state: { schemaVersion: 1, entries: {} }, bytes: null };
    throw error;
  }
}

function checkCopy(pathCheck: PathCheck, rel: string, contract: RuntimeContract, inspectBeforeRepair = false): string {
  const path = pathCheck(rel);
  const seen: string[] = [];
  let corruption: Error | null = null;
  const damaged = (error: Error): void => {
    if (!inspectBeforeRepair) throw error;
    corruption ??= error;
  };
  const walk = (prefix: string): void => {
    const directory = pathCheck(join(rel, prefix));
    for (const name of readdirSync(directory).sort()) {
      const key = prefix ? `${prefix}/${name}` : name;
      const file = pathCheck(join(rel, key));
      try {
        const stat = lstatSync(file);
        if (stat.isDirectory()) walk(key);
        else if (stat.isFile()) {
          if (sha256(readFileSync(file)) !== contract.files[key]) damaged(new Error(`runtime hash mismatch: ${key}; reinstall to repair`));
          seen.push(key);
        } else throw new Error(`unsupported runtime file: ${key}`);
      } catch (error) {
        if (!missing(error)) throw error;
        damaged(error as Error);
      }
    }
  };
  walk('');
  if (corruption) throw corruption;
  if (JSON.stringify(seen.sort()) !== JSON.stringify(Object.keys(contract.files).sort())) throw new Error('runtime inventory mismatch; reinstall to repair');
  return path;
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

export interface RuntimeStore {
  publish(snapshot: RuntimeSnapshot): { generation: string; reused: boolean };
}

// The callback owns the lock for the whole install transaction, including its future skill writes.
export function withRuntimeLock<T>(root: string, action: (store: RuntimeStore) => T): T {
  return withRuntimeLockAtLayout(root, PROJECT_LAYOUT, action);
}

export function withProtectedPackageLock<T>(dataRoot: string,
  action: (store: RuntimeStore) => T | Promise<T>): Promise<Locked<T>> {
  return withProtectedLock(dataRoot, { kind: 'packages' }, lease => action(
    runtimeStore(PROTECTED_LAYOUT, protectedPaths(dataRoot), () => lease.assertOwned(), true),
  ));
}

function runtimeStore(layout: RuntimeLayout, pathCheck: PathCheck, assertActive: () => void, protectedStore = false): RuntimeStore {
  const mutationPath = (rel: string): string => {
    if (protectedStore) assertActive();
    return pathCheck(rel);
  };
  return {
    publish(snapshot) {
      assertActive();
      const contract = validateContract(snapshot.contract);
      if (makeContract(contract.version, snapshot.contents).digest !== contract.digest) throw new Error('runtime snapshot bytes differ from contract');
      const { state, bytes: previous } = registry(layout, pathCheck);
      const key = runtimeKey(contract);
      const old = state.entries[key];
      if (old) {
        try {
          checkCopy(pathCheck, `${layout.generationBase}/${key}/${old.generation}`, contract, protectedStore);
          return { generation: old.generation, reused: true };
        } catch (error) {
          // Only package corruption is repairable in protected storage; guards and I/O fail closed.
          if (protectedStore) {
            if (error instanceof ProtectedGuardError
              || (!missing(error) && !/^Error: runtime (hash mismatch|inventory mismatch)/.test(String(error)))) throw error;
          } else if (/symbolic link|hard link|outside project/.test(String(error))) throw error;
        }
      }
      const generation = randomUUID();
      const rel = `${layout.generationBase}/${key}/${generation}`;
      const directory = mutationPath(rel);
      mkdirSync(directory, { recursive: true });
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
        let current: Buffer | null;
        try { current = readFileSync(target); }
        catch (error) { if (!missing(error)) throw error; current = null; }
        if ((previous === null) !== (current === null)
          || (previous !== null && current !== null && sha256(previous) !== sha256(current))) {
          throw new Error('protected runtime registry changed');
        }
        // Recheck the lock and both rename paths at the publication boundary.
        mutationPath(temporaryRel);
        pathCheck(layout.registry);
        renameSync(source, target);
      } else renameSync(temporary, destination);
      return { generation, reused: false };
    },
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
    const store = runtimeStore(layout, rel => checkedPath(root, rel), () => {
      if (!active) throw new Error('runtime store used after lock release');
    });
    return action(store);
  } finally {
    active = false;
    // An altered lock is not ours to remove. Leave it for explicit recovery.
    if (readFileSync(checkedPath(root, PROJECT_LOCK), 'utf8') === owner) unlinkSync(lock);
  }
}
