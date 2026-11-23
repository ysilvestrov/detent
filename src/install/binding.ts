import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { execGitFile } from '../mcp/git-process.js';
import { gitEnvironment, protectedAbsolutePath } from '../mcp/registration.js';
import type { ProjectBinding } from '../runtime/project-record.js';

function nativePath(path: string, label: string): string {
  protectedAbsolutePath(path, label);
  if (realpathSync.native(path) !== path) throw new Error(`${label} must be a native canonical path`);
  return path;
}

function commonIdentity(path: string): ProjectBinding['gitCommonIdentity'] {
  const stat = lstatSync(nativePath(path, 'Git common directory'), { bigint: true });
  if (!stat.isDirectory() || stat.dev < 0n || stat.ino <= 0n) throw new Error('Git common directory metadata identity is unavailable');
  return { dev: stat.dev.toString(), ino: stat.ino.toString() };
}

function contains(parent: string, path: string): boolean {
  const child = relative(parent, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`);
}

const gitPathSpelling = (path: string): string => process.platform === 'win32' ? path.replaceAll('/', '\\') : path;

function checkMetadataPointer(directory: string, contents: string, expected: string, label: string): void {
  const pointer = gitPathSpelling(contents.replace(/[\r\n]+$/, ''));
  const absolutePointer = isAbsolute(pointer);
  if (pointer === '' || (!absolutePointer && parse(pointer).root)) throw new Error(`invalid ${label}`);
  const absolute = absolutePointer ? pointer : resolve(directory, pointer);
  // Git can report the resolved target and hide the original alias in the pointer.
  if (nativePath(absolute, label) !== expected) throw new Error(`${label} points outside the verified metadata directory`);
  if (!absolutePointer && realpathSync.native(`${directory}${directory.endsWith(sep) ? '' : sep}${pointer}`) !== absolute) {
    throw new Error(`${label} must be a native canonical path`);
  }
}

function checkGitFile(root: string, expected: string): void {
  const contents = readFileSync(join(root, '.git'), 'utf8');
  const prefix = 'gitdir: ';
  if (!contents.startsWith(prefix)) throw new Error('invalid .git file pointer');
  checkMetadataPointer(root, contents.slice(prefix.length), expected, '.git file pointer');
}

function mainListEntry(mainRoot: string, common: string): string {
  const dotGit = join(mainRoot, '.git');
  const stat = lstatSync(dotGit);
  if (stat.isDirectory() && realpathSync.native(dotGit) === dotGit && dotGit === common) return mainRoot;
  // For separate-git-dir, Git lists its primary metadata path rather than the main checkout.
  if (stat.isFile() && stat.nlink === 1 && realpathSync.native(dotGit) === dotGit) {
    checkGitFile(mainRoot, common);
    return common;
  }
  throw new Error('main .git must be a canonical common directory or regular single-link separate-git-dir file');
}

/** Discovery for trusted setup. The caller supplies the verified executable and any saved main root. */
export async function inspectCheckout(cwd: string, gitExecutable: string, knownMainRoot?: string): Promise<{ root: string; binding: ProjectBinding }> {
  nativePath(cwd, 'working directory');
  const gitStat = lstatSync(nativePath(gitExecutable, 'Git executable'));
  if (!gitStat.isFile() || gitStat.nlink !== 1) throw new Error('Git executable must be a canonical regular file without links');

  const git = async (directory: string, ...args: string[]): Promise<string> => {
    const bytes = await execGitFile(gitExecutable, ['-c', 'protocol.allow=never', ...args], {
      cwd: directory, env: gitEnvironment(), maxBuffer: 1024 * 1024, timeout: 5000,
    });
    return bytes.toString('utf8');
  };
  const gitPath = async (directory: string, field: string): Promise<string> => {
    const stdout = await git(directory, 'rev-parse', '--path-format=absolute', field);
    return nativePath(gitPathSpelling(stdout.replace(/\n$/, '')), 'Git checkout or metadata path');
  };

  const common = await gitPath(cwd, '--git-common-dir');
  const before = commonIdentity(common);
  const root = await gitPath(cwd, '--show-toplevel');
  const gitDir = await gitPath(cwd, '--absolute-git-dir');
  if (!contains(root, cwd)) throw new Error('working directory is outside the Git checkout');
  const linked = gitDir !== common;
  const listed = (await git(root, 'worktree', 'list', '--porcelain', '-z')).split('\0')
    .filter(field => field.startsWith('worktree ')).map(field => gitPathSpelling(field.slice('worktree '.length)));
  const primary = listed[0];
  if (!primary || (linked && !listed.includes(root))) throw new Error('Git worktree membership could not be verified');

  if (linked && primary === common && knownMainRoot === undefined) {
    throw new Error('For a separate Git directory, run setup from the main checkout first');
  }
  const mainRoot = nativePath(knownMainRoot ?? (linked ? primary : root), 'main checkout');
  if (await gitPath(mainRoot, '--show-toplevel') !== mainRoot
    || await gitPath(mainRoot, '--absolute-git-dir') !== common
    || await gitPath(mainRoot, '--git-common-dir') !== common) throw new Error('Git main checkout identity mismatch');
  if (primary !== mainListEntry(mainRoot, common) || (root !== mainRoot) !== linked) {
    throw new Error('Git worktree membership could not be verified');
  }
  if (linked) {
    const dotGit = nativePath(join(root, '.git'), 'linked .git file');
    const stat = lstatSync(dotGit);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('linked .git must be a canonical regular single-link file');
    checkGitFile(root, gitDir);
    const commonFile = nativePath(join(gitDir, 'commondir'), 'linked Git commondir file');
    const commonStat = lstatSync(commonFile);
    if (!commonStat.isFile() || commonStat.nlink !== 1) throw new Error('linked Git commondir must be a canonical regular single-link file');
    checkMetadataPointer(gitDir, readFileSync(commonFile, 'utf8'), common, 'linked Git commondir pointer');
  }
  if (contains(root, gitExecutable) || contains(mainRoot, gitExecutable)) throw new Error('Git executable is inside a checkout');
  const after = commonIdentity(common);
  if (before.dev !== after.dev || before.ino !== after.ino) throw new Error('Git common directory metadata identity changed during checkout discovery');
  return { root, binding: { mainRoot, gitCommonDir: common, gitCommonIdentity: after, gitExecutable } };
}
