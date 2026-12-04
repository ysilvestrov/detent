import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { parseProtectedRecord, projectIdFor, type ProjectBinding, type ProtectedRecord } from '../runtime/project-record.js';
import { protectedPath } from '../runtime/protected-lock.js';

const MAX_PROJECTS = 64;
const MAX_REGISTRATION_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
const sameNativePath = (left: string, right: string): boolean => win32.normalize(left).toLocaleLowerCase('en-US') === win32.normalize(right).toLocaleLowerCase('en-US');

export type ReadOnlyProtectedRecord = Readonly<{ record: ProtectedRecord; bytes: Buffer }>;
export type LocalProjectStateResult =
  | Readonly<{ status: 'found'; dataRoot: string; binding: ProjectBinding; record: ProtectedRecord; root: string }>
  | Readonly<{ status: 'not-found' | 'unsafe' | 'ambiguous'; reason: string }>;
export type LocalProjectStateAtInput = Readonly<{
  cwd: string;
  localAppDataRoot: string;
  dataRoot: string;
  /** @internal Test seam; production always supplies os.tmpdir(). */
  tempRoot: string;
}>;

function conflict(message: string): never { throw new Error(message); }

function canonicalDirectory(path: string, label: string): string {
  if (process.platform !== 'win32') return conflict(`${label} is supported only on Windows`);
  if (!win32.isAbsolute(path) || win32.normalize(path) !== path || !/^[A-Za-z]:\\/u.test(path)
    || path.startsWith('\\\\')) return conflict(`${label} must be an ordinary canonical Windows path`);
  if (!sameNativePath(realpathSync.native(path), path)) return conflict(`${label} is not a native canonical path`);
  for (let current = path; ; current = dirname(current)) {
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !sameNativePath(realpathSync.native(current), current)) {
      return conflict(`${label} has an unsafe or noncanonical ancestor`);
    }
    if (dirname(current) === current) break;
  }
  return realpathSync.native(path);
}

const keyPath = (path: string): string => win32.normalize(path).toLocaleLowerCase('en-US');
function contains(parent: string, child: string): boolean {
  const relative = win32.relative(keyPath(parent), keyPath(child));
  return relative === '' || (!win32.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\'));
}
function overlaps(left: string, right: string): boolean { return contains(left, right) || contains(right, left); }

function currentCheckoutRoots(cwd: string): string[] {
  const roots: string[] = [];
  for (let current = cwd; ; current = dirname(current)) {
    try { lstatSync(join(current, '.git')); roots.push(current); }
    catch (error) { if (!missing(error)) throw error; }
    if (dirname(current) === current) break;
  }
  return roots;
}

/** Bounded stable read shared by doctor and the internal project locator. */
export function readProtectedProjectRegistration(dataRoot: string, projectId: string,
  maxBytes = MAX_REGISTRATION_BYTES): ReadOnlyProtectedRecord | null {
  if (!/^[a-f0-9]{64}$/u.test(projectId)) throw new Error('invalid protected project directory id');
  const relative = `projects/${projectId}/registration.json`;
  const path = protectedPath(dataRoot, relative);
  let first;
  try { first = lstatSync(path, { bigint: true }); }
  catch (error) { if (missing(error)) return null; throw error; }
  if (!first.isFile() || first.nlink !== 1n || first.size > maxBytes || realpathSync.native(path) !== path) {
    throw new Error('protected registration must be a bounded canonical single-link file');
  }
  const fd = openSync(path, 'r');
  let bytes: Buffer;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.size > maxBytes || opened.dev !== first.dev || opened.ino !== first.ino) {
      throw new Error('protected registration changed before bounded read');
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > maxBytes) throw new Error('protected registration exceeds the bounded read limit');
    const after = fstatSync(fd, { bigint: true });
    const currentPath = lstatSync(protectedPath(dataRoot, relative), { bigint: true });
    if (opened.dev !== after.dev || opened.ino !== after.ino || opened.size !== after.size
      || opened.mtimeNs !== after.mtimeNs || opened.ctimeNs !== after.ctimeNs
      || first.dev !== currentPath.dev || first.ino !== currentPath.ino || !currentPath.isFile() || currentPath.nlink !== 1n) {
      throw new Error('protected registration changed during bounded read');
    }
    bytes = Buffer.from(buffer.subarray(0, length));
  } finally { closeSync(fd); }
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) throw new Error('protected registration is not exact UTF-8');
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { throw new Error('protected registration JSON is invalid'); }
  const record = parseProtectedRecord(parsed);
  if (record.projectId !== projectId || projectIdFor(record) !== projectId) {
    throw new Error('protected project directory does not match the registration identity');
  }
  return { record, bytes };
}

export function readProtectedProjectRecord(dataRoot: string, binding: ProjectBinding): ReadOnlyProtectedRecord | null {
  const projectId = projectIdFor(binding);
  const snapshot = readProtectedProjectRegistration(dataRoot, projectId);
  if (!snapshot) return null;
  const record = snapshot.record;
  if (record.mainRoot !== binding.mainRoot || record.gitCommonDir !== binding.gitCommonDir
    || record.gitExecutable !== binding.gitExecutable || record.gitCommonIdentity.dev !== binding.gitCommonIdentity.dev
    || record.gitCommonIdentity.ino !== binding.gitCommonIdentity.ino) {
    throw new Error('protected registration differs from the requested project binding');
  }
  return snapshot;
}

function safeExistingDirectory(path: string, label: string): boolean {
  try { canonicalDirectory(path, label); return true; }
  catch (error) { if (missing(error)) return false; throw error; }
}

function dataRootAncestors(dataRoot: string, localAppDataRoot: string): string[] {
  const ancestors: string[] = [];
  for (let current = dataRoot; ; current = dirname(current)) {
    ancestors.push(current);
    if (keyPath(current) === keyPath(localAppDataRoot)) return ancestors;
    if (dirname(current) === current) throw new Error('data root is outside local application data');
  }
}

export function locateLocalProjectStateAt(input: LocalProjectStateAtInput): LocalProjectStateResult {
  try {
    const localAppDataRoot = canonicalDirectory(input.localAppDataRoot, 'local application data');
    if (!sameNativePath(input.dataRoot, join(localAppDataRoot, 'detent'))) throw new Error('protected root is not the canonical local Detent data root');
    const cwd = canonicalDirectory(input.cwd, 'current working directory');
    const tempRoot = canonicalDirectory(input.tempRoot, 'temporary directory');
    if (overlaps(input.dataRoot, cwd) || currentCheckoutRoots(cwd).some(root => overlaps(input.dataRoot, root))
      || overlaps(input.dataRoot, tempRoot)) {
      throw new Error('protected data root overlaps the current checkout or temporary directory');
    }
    let dataRootExists = false;
    let dataRoot = input.dataRoot;
    try { dataRoot = canonicalDirectory(input.dataRoot, 'protected data root'); dataRootExists = true; }
    catch (error) { if (!missing(error)) throw error; }
    if (!dataRootExists) return { status: 'not-found', reason: 'canonical local Detent data root is absent' };

    const projectsPath = protectedPath(dataRoot, 'projects');
    let projects;
    try { projects = lstatSync(projectsPath); }
    catch (error) {
      if (missing(error)) return { status: 'not-found', reason: 'no local project registrations are present' };
      throw error;
    }
    if (!projects.isDirectory() || projects.isSymbolicLink() || realpathSync.native(projectsPath) !== projectsPath) {
      throw new Error('protected projects directory is unsafe or noncanonical');
    }
    const entries = readdirSync(projectsPath).sort();
    if (entries.length > MAX_PROJECTS) throw new Error('too many protected project registrations to inspect safely');
    const records: ReadOnlyProtectedRecord[] = [];
    let totalBytes = 0;
    for (const projectId of entries) {
      if (totalBytes >= MAX_TOTAL_BYTES) throw new Error('protected registration inventory exceeds the read limit');
      if (!/^[a-f0-9]{64}$/u.test(projectId)) throw new Error(`unrecognized protected project directory: ${projectId}`);
      const directory = protectedPath(dataRoot, `projects/${projectId}`);
      const directoryStat = lstatSync(directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || realpathSync.native(directory) !== directory) {
        throw new Error(`protected project directory is unsafe or noncanonical: ${projectId}`);
      }
      const snapshot = readProtectedProjectRegistration(dataRoot, projectId,
        Math.min(MAX_REGISTRATION_BYTES, MAX_TOTAL_BYTES - totalBytes));
      if (!snapshot) continue;
      totalBytes += snapshot.bytes.length;
      if (totalBytes > MAX_TOTAL_BYTES) throw new Error('protected registration inventory exceeds the read limit');
      records.push(snapshot);
    }

    const ancestors = dataRootAncestors(dataRoot, localAppDataRoot);
    const matches: { record: ProtectedRecord; root: string }[] = [];
    for (const { record } of records) {
      const registeredPaths = [record.mainRoot, record.gitCommonDir, ...record.worktrees.map(tree => tree.root)];
      if (registeredPaths.some(path => ancestors.some(ancestor => overlaps(ancestor, path)))) {
        throw new Error('protected data root or its application-data ancestors overlap a registered checkout or Git directory');
      }
      const roots = [...new Set([record.mainRoot, ...record.worktrees.map(tree => tree.root)].map(keyPath))];
      for (const rootKey of roots) {
        const root = [record.mainRoot, ...record.worktrees.map(tree => tree.root)].find(path => keyPath(path) === rootKey)!;
        if (!contains(root, cwd)) continue;
        if (safeExistingDirectory(root, 'registered checkout root')) matches.push({ record, root });
      }
    }
    if (matches.length === 0) return { status: 'not-found', reason: 'current directory is outside every registered project checkout' };
    if (matches.length !== 1) return { status: 'ambiguous', reason: 'current directory belongs to multiple or nested registered project roots' };
    const match = matches[0]!;
    return { status: 'found', dataRoot, binding: {
      mainRoot: match.record.mainRoot, gitCommonDir: match.record.gitCommonDir,
      gitCommonIdentity: { ...match.record.gitCommonIdentity }, gitExecutable: match.record.gitExecutable,
    }, record: match.record, root: match.root };
  } catch (error) {
    return { status: 'unsafe', reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Production entry point: only the operating system's canonical LOCALAPPDATA is trusted. */
export function locateLocalProjectState(cwd = process.cwd()): LocalProjectStateResult {
  if (process.platform !== 'win32') return { status: 'not-found', reason: 'local project state lookup is Windows-only' };
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return { status: 'not-found', reason: 'LOCALAPPDATA is unavailable' };
  try { canonicalDirectory(localAppData, 'local application data'); }
  catch (error) {
    if (missing(error)) return { status: 'not-found', reason: 'canonical LOCALAPPDATA path is absent' };
    return { status: 'unsafe', reason: error instanceof Error ? error.message : String(error) };
  }
  return locateLocalProjectStateAt({ cwd, localAppDataRoot: localAppData,
    dataRoot: join(localAppData, 'detent'), tempRoot: tmpdir() });
}
