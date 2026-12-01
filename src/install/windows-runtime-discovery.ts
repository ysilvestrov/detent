import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { WINDOWS_WORKSPACE_SUPPORT_EVIDENCE, type WindowsWorkspaceSupportEvidence } from './windows-profile-support.js';

const MAX_BYTES = 512 * 1024 * 1024;

export type WindowsRuntimeDiscoveryInput = Readonly<{
  /** Override points are intended for deterministic tests; production uses process values. */
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  execPath?: string;
  path?: string;
  home?: string;
  /** These roots are caller-supplied writable exclusions and must already exist. */
  checkoutRoots: readonly string[];
  gitRoots: readonly string[];
  tempRoots: readonly string[];
  evidence?: WindowsWorkspaceSupportEvidence;
}>;

export type WindowsRuntimePaths = Readonly<{
  nodeExecutable: string;
  codexExecutable: string;
  reviewerExecutable: string;
  gitExecutable: string;
  dataRoot: string;
}>;

export type WindowsRuntimeDiscoveryResult =
  | Readonly<{ kind: 'candidate'; paths: WindowsRuntimePaths; evidence: 'windows-workspace-static-paths' }>
  | Readonly<{ kind: 'needs-action'; reason: string }>;

function fail(reason: string): never { throw new Error(reason); }
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
function lower(path: string): string { return win32.normalize(path).toLocaleLowerCase('en-US'); }
function sameNativePath(left: string, right: string): boolean { return lower(left) === lower(right); }
function inside(root: string, path: string): boolean {
  const relative = win32.relative(lower(root), lower(path));
  return relative === '' || (!win32.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\'));
}

function ordinary(path: string, label: string): void {
  if (!win32.isAbsolute(path) || win32.normalize(path) !== path || !/^[A-Za-z]:\\/u.test(path) || path.startsWith('\\\\')) {
    fail(`${label} must be an ordinary absolute Windows path`);
  }
  const root = win32.parse(path).root;
  const parts = path.slice(root.length).split('\\');
  if (parts.some(part => part === '' || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/u.test(part)
    || /[ .]$/u.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) {
    fail(`${label} contains a nonordinary Windows path component`);
  }
}

function canonical(path: string, label: string, final: 'file' | 'directory'): string {
  ordinary(path, label);
  if (!sameNativePath(realpathSync.native(win32.parse(path).root), win32.parse(path).root)) fail(`${label} has a noncanonical volume root`);
  let current = win32.parse(path).root;
  for (const [index, part] of path.slice(current.length).split('\\').entries()) {
    current = join(current, part);
    let stat;
    try { stat = lstatSync(current, { bigint: true }); }
    catch (error) { if (missing(error)) fail(`${label} is missing`); throw error; }
    if (stat.isSymbolicLink() || !sameNativePath(realpathSync.native(current), current) || stat.dev < 0n || stat.ino <= 0n) {
      fail(`${label} is not a canonical native path`);
    }
    if (index < path.slice(win32.parse(path).root.length).split('\\').length - 1 && !stat.isDirectory()) fail(`${label} has a nondirectory ancestor`);
    if (index === path.slice(win32.parse(path).root.length).split('\\').length - 1) {
      if (final === 'directory' && !stat.isDirectory()) fail(`${label} is not a directory`);
      if (final === 'file' && (!stat.isFile() || stat.nlink !== 1n)) fail(`${label} is not a regular single-link file`);
    }
  }
  return realpathSync.native(path);
}

function digest(path: string, expected: string, label: string): void {
  canonical(path, label, 'file');
  const initial = lstatSync(path, { bigint: true });
  if (initial.size > BigInt(MAX_BYTES)) fail(`${label} exceeds the checksum size limit`);
  const fd = openSync(path, 'r');
  const hash = createHash('sha256');
  let total = 0;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== initial.dev || opened.ino !== initial.ino) fail(`${label} changed before checksum`);
    const buffer = Buffer.alloc(128 * 1024);
    while (true) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (!read) break;
      total += read;
      if (total > MAX_BYTES) fail(`${label} exceeds the checksum size limit`);
      hash.update(buffer.subarray(0, read));
    }
    const after = fstatSync(fd, { bigint: true });
    const currentPath = lstatSync(path, { bigint: true });
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size
      || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs
      || currentPath.dev !== opened.dev || currentPath.ino !== opened.ino || currentPath.nlink !== 1n
      || !sameNativePath(realpathSync.native(path), path)) fail(`${label} changed during checksum`);
  } finally { closeSync(fd); }
  if (hash.digest('hex') !== expected) fail(`${label} checksum does not match the reviewed release`);
}

function existingCandidate(path: string, label: string, expected: string, exclusions: readonly string[]): string | null {
  let actual: string;
  try { actual = canonical(path, label, 'file'); } catch (error) { if (missing(error) || / is missing$/u.test(String((error as Error).message))) return null; throw error; }
  for (const root of exclusions) if (inside(root, actual)) fail(`${label} is inside a checkout, Git, or temporary writable root`);
  digest(actual, expected, label);
  return actual;
}

function discover(input: WindowsRuntimeDiscoveryInput): WindowsRuntimeDiscoveryResult {
  try {
    if ((input.platform ?? process.platform) !== 'win32') fail('Windows runtime discovery is available only on Windows');
    const env = input.env ?? process.env;
    const localAppData = env.LOCALAPPDATA;
    if (!localAppData) fail('LOCALAPPDATA is unavailable');
    const canonicalLocalAppData = canonical(localAppData, 'local application data root', 'directory');
    const dataRoot = join(canonicalLocalAppData, 'detent');
    ordinary(dataRoot, 'protected data root');
    const exclusions = [...input.checkoutRoots, ...input.gitRoots, ...input.tempRoots];
    for (const [index, root] of exclusions.entries()) canonical(root, `writable exclusion ${index + 1}`, 'directory');
    const evidence = input.evidence ?? WINDOWS_WORKSPACE_SUPPORT_EVIDENCE;
    const nodeSpelling = input.execPath ?? process.execPath;
    for (const root of exclusions) if (inside(root, nodeSpelling)) fail('Node executable is inside a checkout, Git, or temporary writable root');
    digest(nodeSpelling, evidence.nodeSha256, 'Node executable');
    const nodeExecutable = canonical(nodeSpelling, 'Node executable', 'file');
    const pathEntries = (input.path ?? env.PATH ?? '').split(';').filter(Boolean);
    const directories: string[] = [];
    for (const [index, entry] of pathEntries.entries()) {
      try {
        ordinary(entry, `PATH entry ${index + 1}`);
        directories.push(canonical(entry, `PATH entry ${index + 1}`, 'directory'));
      } catch {
        // PATH is ambient state: stale, malformed, or inaccessible unrelated
        // entries are ignored. Any selected executable is still checked below.
      }
    }
    const find = (name: string, expected: string, label: string): string | null => {
      for (const directory of directories) {
        const found = existingCandidate(join(directory, name), label, expected, exclusions);
        if (found) return found;
      }
      return null;
    };
    let codexExecutable = find('codex.exe', evidence.codexSha256, 'Codex CLI 0.166.0 executable');
    if (!codexExecutable) {
      const home = input.home ?? env.USERPROFILE ?? homedir();
      ordinary(home, 'user home');
      const standalone = join(home, '.codex', 'packages', 'standalone', 'releases', '0.166.0-x86_64-pc-windows-msvc', 'bin', 'codex.exe');
      codexExecutable = existingCandidate(standalone, 'Codex CLI 0.166.0 standalone executable', evidence.codexSha256, exclusions);
    }
    if (!codexExecutable) fail('Codex CLI 0.166.0 executable was not found as a reviewed candidate');
    const reviewerExecutable = find('claude.exe', evidence.reviewerSha256, 'Claude executable');
    if (!reviewerExecutable) fail('Claude executable was not found as a canonical PATH candidate');
    let gitExecutable: string | undefined;
    for (const directory of directories) {
      const candidate = join(directory, 'git.exe');
      const parent = dirname(candidate);
      if (win32.basename(parent).toLocaleLowerCase('en-US') === 'cmd'
        && win32.basename(dirname(parent)).toLocaleLowerCase('en-US') === 'git') {
        const neighboring = join(dirname(parent), 'bin', 'git.exe');
        const resolved = existingCandidate(neighboring, 'Git executable', evidence.gitSha256, exclusions);
        if (resolved) { gitExecutable = resolved; break; }
      }
      const found = existingCandidate(candidate, 'Git executable', evidence.gitSha256, exclusions);
      if (found) { gitExecutable = found; break; }
    }
    if (!gitExecutable) fail('Git executable was not found as a canonical PATH candidate');
    return { kind: 'candidate', evidence: 'windows-workspace-static-paths', paths: { nodeExecutable, codexExecutable, reviewerExecutable, gitExecutable, dataRoot } };
  } catch (error) { return { kind: 'needs-action', reason: error instanceof Error ? error.message : String(error) }; }
}

/** Read-only discovery; it does not execute candidates, write profiles, or prove activation/native protection. */
export function discoverWindowsRuntime(input: WindowsRuntimeDiscoveryInput): WindowsRuntimeDiscoveryResult {
  return discover(input);
}
