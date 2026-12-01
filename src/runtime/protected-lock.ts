import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { safeComponent, sha256 } from './contract.js';

export type LockTarget = { kind: 'packages' } | { kind: 'project'; projectId: string };
export type Locked<T> = { status: 'ok'; value: T } | { status: 'busy' };
export interface WriterLease { assertOwned(): void }
interface Owner { pid: number; token: string; state: 'held' | 'abandoned' }
interface Snapshot { owner: Owner; bytes: string }
const RETRY = Symbol('changed protected lock identity');
type Observation = Snapshot | null | typeof RETRY;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
class RepairRequired extends Error {}
const repair = () => new RepairRequired('invalid protected lock; verified repair required');

// Callers supply the native canonical root. Do not silently bless an alias supplied by a caller.
export function protectedPath(dataRoot: string, relativePath: string): string {
  const parts = relativePath.split('/');
  if (isAbsolute(relativePath) || !parts.every(safeComponent)) throw new Error('unsafe protected path');
  if (!isAbsolute(dataRoot) || resolve(dataRoot) !== dataRoot || realpathSync.native(dataRoot) !== dataRoot) {
    throw new Error('protected root must be native canonical');
  }
  const rootStat = lstatSync(dataRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('unsafe protected root symbolic link/type');
  let current = dataRoot;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) throw new Error('protected symbolic link');
      if (stat.isFile() && stat.nlink !== 1) throw new Error('protected hard link');
      if (!stat.isFile() && !stat.isDirectory()) throw new Error('unsafe protected path type');
      if (index < parts.length - 1 && !stat.isDirectory()) throw new Error('unsafe protected ancestor type');
      if (realpathSync.native(current) !== current) throw new Error('protected path must be native canonical');
    } catch (error) { if (!missing(error)) throw error; }
  }
  return current;
}

function directories(root: string, rel: string): void {
  const parts = rel.split('/');
  for (let count = 1; count <= parts.length; count++) {
    const prefix = parts.slice(0, count).join('/');
    const path = protectedPath(root, prefix);
    try { mkdirSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (!lstatSync(protectedPath(root, prefix)).isDirectory()) throw new Error('unsafe protected directory type');
  }
}

function snapshot(root: string, rel: string): Observation {
  const directory = protectedPath(root, rel);
  let identity: ReturnType<typeof lstatSync>;
  try {
    identity = lstatSync(directory);
    if (!identity.isDirectory()) throw repair();
  } catch (error) { if (missing(error)) return null; throw error; }
  const unchanged = (): boolean => {
    try {
      const current = lstatSync(protectedPath(root, rel));
      return current.dev === identity.dev && current.ino === identity.ino;
    } catch (error) { if (missing(error)) return false; throw error; }
  };
  try {
    const names = readdirSync(protectedPath(root, rel));
    if (names.length !== 1 || names[0] !== 'owner.json') throw repair();
    const file = protectedPath(root, `${rel}/owner.json`);
    if (!lstatSync(file).isFile()) throw repair();
    const bytes = readFileSync(file, 'utf8');
    let value: unknown;
    try { value = JSON.parse(bytes); } catch { throw repair(); }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw repair();
    const record = value as Record<string, unknown>;
    if (Object.keys(record).sort().join(',') !== 'pid,state,token'
      || !Number.isSafeInteger(record.pid) || (record.pid as number) <= 0
      || typeof record.token !== 'string' || !UUID.test(record.token)
      || (record.state !== 'held' && record.state !== 'abandoned')) throw repair();
    return unchanged() ? { owner: record as unknown as Owner, bytes } : RETRY;
  } catch (error) {
    // Release moves the whole slot before removing its owner. A partial observation
    // belongs to the retired identity; inspect the new published identity on retry.
    if (missing(error) || error instanceof RepairRequired) {
      if (!unchanged()) return RETRY;
      if (missing(error)) throw repair();
    }
    throw error;
  }
}

function same(actual: Observation, expected: string): boolean {
  return actual !== null && actual !== RETRY && sha256(actual.bytes) === sha256(expected);
}
function assertOwner(root: string, rel: string, bytes: string): void {
  if (!same(snapshot(root, rel), bytes)) throw new Error('protected lock ownership changed');
}
function removeOwned(root: string, rel: string, bytes: string): void {
  assertOwner(root, rel, bytes);
  unlinkSync(protectedPath(root, `${rel}/owner.json`));
  rmdirSync(protectedPath(root, rel));
}
function release(root: string, rel: string, bytes: string): void {
  assertOwner(root, rel, bytes);
  const retired = `${rel}.release-${randomUUID()}`;
  const destination = protectedPath(root, retired);
  assertOwner(root, rel, bytes);
  renameSync(protectedPath(root, rel), destination);
  removeOwned(root, retired, bytes);
}

function confirmedDead(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

async function abandon(root: string, rel: string, held: Snapshot, deadline: number): Promise<void> {
  // Keep the temporary outside the published slot: its only member is always owner.json.
  const temporary = `${rel}.abandon-${randomUUID()}.tmp`;
  const bytes = JSON.stringify({ ...held.owner, state: 'abandoned' });
  const path = protectedPath(root, temporary);
  writeFileSync(path, bytes, { flag: 'wx' });
  try {
    while (true) {
      if (!same(snapshot(root, rel), held.bytes)) return;
      const destination = protectedPath(root, `${rel}/owner.json`);
      const source = protectedPath(root, temporary);
      try {
        renameSync(source, destination);
        return;
      } catch (error) {
        // Windows may reject a simultaneous replacement while the other recoverer
        // is publishing abandonment. Retry only while the exact dead owner remains;
        // all other access errors retain their original failure semantics.
        const code = (error as NodeJS.ErrnoException).code;
        if (!['EPERM', 'EACCES'].includes(code ?? '')) throw error;
        const current = snapshot(root, rel);
        if (current !== RETRY && !same(current, held.bytes)) return;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw error;
        await new Promise<void>(done => setTimeout(done, Math.min(50, remaining)));
        // The wait crosses a handoff boundary: do not issue a late rename, and
        // do not rely on the paths or liveness observed before it.
        if (performance.now() >= deadline || !confirmedDead(held.owner.pid)) throw error;
      }
    }
  } finally {
    try {
      const checked = protectedPath(root, temporary);
      if (readFileSync(checked, 'utf8') !== bytes) throw new Error('protected temporary ownership changed');
      unlinkSync(checked);
    } catch (error) { if (!missing(error)) throw error; }
  }
}

export async function withProtectedLock<T>(dataRoot: string, target: LockTarget,
  action: (lease: WriterLease) => T | Promise<T>): Promise<Locked<T>> {
  const deadline = performance.now() + 5000;
  if (target.kind !== 'packages' && (target.kind !== 'project' || !/^[a-f0-9]{64}$/.test(target.projectId))) {
    throw new Error('invalid protected projectId');
  }
  const base = target.kind === 'packages' ? 'locks/packages' : `locks/projects/${target.projectId}`;
  directories(dataRoot, dirname(base).replaceAll('\\', '/'));
  let rel = base;
  const abandoned = new Set<string>();
  while (performance.now() < deadline) {
    const current = snapshot(dataRoot, rel);
    if (current === RETRY) {
      const remaining = deadline - performance.now();
      if (remaining > 0) await new Promise<void>(done => setTimeout(done, Math.min(50, remaining)));
      continue;
    }
    if (current?.owner.state === 'abandoned') {
      if (abandoned.has(rel)) throw repair();
      abandoned.add(rel);
      rel = `${base}.after-${current.owner.token}`;
      continue;
    }
    if (current) {
      if (confirmedDead(current.owner.pid)) {
        await abandon(dataRoot, rel, current, deadline);
        continue;
      }
    } else {
      const token = randomUUID();
      const bytes = JSON.stringify({ pid: process.pid, token, state: 'held' });
      const staging = `${rel}.claim-${token}`;
      mkdirSync(protectedPath(dataRoot, staging));
      writeFileSync(protectedPath(dataRoot, `${staging}/owner.json`), bytes, { flag: 'wx' });
      let claimed = false;
      try {
        // A published directory must never be empty: rename cannot replace another contender.
        const destination = protectedPath(dataRoot, rel);
        if (snapshot(dataRoot, rel) === null && performance.now() < deadline) {
          assertOwner(dataRoot, staging, bytes);
          try { renameSync(protectedPath(dataRoot, staging), destination); claimed = true; }
          catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            // Definite collisions remain contention even if the winning writer already released.
            // Windows reports EPERM/EACCES for a nonempty destination; prove contention before retrying.
            if (code !== 'EEXIST' && code !== 'ENOTEMPTY') {
              if (!['EPERM', 'EACCES'].includes(code ?? '')) throw error;
              const contender = snapshot(dataRoot, rel);
              if (contender === null || contender === RETRY) throw error;
            }
          }
        }
      } finally { if (!claimed) removeOwned(dataRoot, staging, bytes); }
      if (claimed) {
        let active = true;
        const lease: WriterLease = { assertOwned() {
          if (!active) throw new Error('protected writer lease is closed');
          assertOwner(dataRoot, rel, bytes);
        } };
        try {
          if (performance.now() >= deadline) return { status: 'busy' };
          lease.assertOwned();
          if (performance.now() >= deadline) return { status: 'busy' };
          return { status: 'ok', value: await action(lease) };
        } finally { active = false; release(dataRoot, rel, bytes); }
      }
    }
    const remaining = deadline - performance.now();
    if (remaining > 0) await new Promise<void>(done => setTimeout(done, Math.min(50, remaining)));
  }
  return { status: 'busy' };
}
