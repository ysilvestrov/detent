import { realpathSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, parse, resolve, sep } from 'node:path';

const windows = process.platform === 'win32';
const gitPathSpelling = (path: string): string => windows ? path.replaceAll('/', '\\') : path;
type ReadGit = (cwd: string, args: string[]) => Promise<Buffer>;

export function absolutePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !isAbsolute(value) || normalize(value) !== value) throw new Error('invalid registration ' + label + ': expected canonical absolute path');
  return value;
}

// Spelling only. Native identity checks belong to live admission and trusted setup.
export function protectedAbsolutePath(value: unknown, label: string): string {
  const path = absolutePath(value, label);
  const root = parse(path).root;
  if (path.includes('\0') || (path.endsWith(sep) && path !== root)
    || (windows && !/^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\)$/.test(root))
    || (windows && /^\\\\[?.]\\/.test(root))) throw new Error('invalid protected ' + label + ': expected canonical absolute path');
  return path;
}

export function checkedNativePath(path: string, label: string): string {
  protectedAbsolutePath(path, label);
  if (realpathSync.native(path) !== path) throw new Error(label + ' must be a native canonical path');
  return path;
}

export async function commonMetadataIdentity(path: string): Promise<{ dev: string; ino: string }> {
  const stat = await lstat(checkedNativePath(path, 'Git common directory'), { bigint: true });
  if (!stat.isDirectory() || stat.dev < 0n || stat.ino <= 0n) throw new Error('Git common directory metadata identity is unavailable');
  return { dev: stat.dev.toString(), ino: stat.ino.toString() };
}

function decodePathText(bytes: Buffer, label: string): string {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) throw new Error(label + ' must use valid UTF-8');
  return text;
}

export async function canonicalGitPath(git: ReadGit, cwd: string, field: string): Promise<string> {
  const label = 'Git checkout or metadata path';
  const text = decodePathText(await git(cwd, ['rev-parse', '--path-format=absolute', field]), label);
  if (!text.endsWith('\n')) throw new Error(label + ' is missing its output terminator');
  // Preserve the spelling exactly except for Git's Windows separators and the output terminator.
  return checkedNativePath(gitPathSpelling(text.slice(0, -1)), label);
}

export async function canonicalWorktreeList(git: ReadGit, cwd: string): Promise<string[]> {
  const text = decodePathText(await git(cwd, ['worktree', 'list', '--porcelain', '-z']), 'Git worktree list');
  if (!text.endsWith('\0')) throw new Error('Git worktree membership could not be verified');
  return text.split('\0').filter(field => field.startsWith('worktree ')).map(field => gitPathSpelling(field.slice('worktree '.length)));
}

export async function checkMainCheckout(git: ReadGit, main: string, common: string): Promise<void> {
  checkedNativePath(main, 'main checkout');
  if (await canonicalGitPath(git, main, '--show-toplevel') !== main
    || await canonicalGitPath(git, main, '--absolute-git-dir') !== common
    || await canonicalGitPath(git, main, '--git-common-dir') !== common) throw new Error('Git main checkout identity mismatch');
}

async function readPointerFile(path: string, label: string, signal?: AbortSignal): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(path) !== path) {
    throw new Error(label + ' must be a canonical regular single-link file');
  }
  if (stat.size > 1024 * 1024) throw new Error(label + ' exceeds the Git pointer size limit');
  return decodePathText(await readFile(path, { signal }), label);
}

function checkMetadataPointer(directory: string, contents: string, expected: string, label: string): void {
  const pointer = gitPathSpelling(contents.replace(/[\r\n]+$/, ''));
  const absolutePointer = isAbsolute(pointer);
  if (pointer === '' || (!absolutePointer && parse(pointer).root)) throw new Error('invalid ' + label);
  const absolute = absolutePointer ? pointer : resolve(directory, pointer);
  // Git's resolved output can hide aliases in the original pointer.
  if (checkedNativePath(absolute, label) !== expected) throw new Error(label + ' points outside its verified destination');
  if (absolutePointer) return;
  const original = directory + (directory.endsWith(sep) ? '' : sep) + pointer;
  if (realpathSync.native(original) !== absolute) throw new Error(label + ' must be a native canonical path');
  // Inspect relative components before '..' can remove an alias from the final path.
  let parent = directory;
  for (const component of pointer.split(sep)) {
    if (component === '..') parent = dirname(parent);
    else if (component !== '' && component !== '.') parent = checkedNativePath(join(parent, component), label);
  }
}

async function checkGitFile(root: string, expected: string, label: string, signal?: AbortSignal): Promise<void> {
  const contents = await readPointerFile(join(root, '.git'), label, signal);
  const prefix = 'gitdir: ';
  if (!contents.startsWith(prefix)) throw new Error('invalid .git file pointer');
  checkMetadataPointer(root, contents.slice(prefix.length), expected, '.git file pointer');
}

async function mainListEntry(main: string, common: string, signal?: AbortSignal): Promise<string> {
  const dotGit = join(main, '.git');
  const stat = await lstat(dotGit);
  if (stat.isDirectory() && realpathSync.native(dotGit) === dotGit && dotGit === common) return main;
  if (!stat.isFile()) throw new Error('main .git must be a canonical common directory or regular single-link separate-git-dir file');
  // With separate-git-dir, Git lists its primary metadata path instead of the main checkout.
  await checkGitFile(main, common, 'main .git', signal);
  return common;
}

export async function checkWorktreeMetadata(root: string, main: string, gitDir: string, common: string, listed: string[], signal?: AbortSignal): Promise<void> {
  const linked = root !== main;
  if (linked === (gitDir === common) || listed[0] !== await mainListEntry(main, common, signal)
    || (linked && !listed.includes(root))) {
    throw new Error('Git worktree membership could not be verified');
  }
  if (!linked) return;
  if (dirname(gitDir) !== join(common, 'worktrees')) {
    throw new Error('Linked checkout does not use a registered private Git directory. Check this checkout with git worktree repair.');
  }
  await checkGitFile(root, gitDir, 'linked .git', signal);
  const commondir = await readPointerFile(join(gitDir, 'commondir'), 'linked Git commondir', signal);
  checkMetadataPointer(gitDir, commondir, common, 'linked Git commondir pointer');
  // The shared worktree list proves membership, while the private gitdir file identifies this checkout.
  const backlink = await readPointerFile(join(gitDir, 'gitdir'), 'linked Git backlink', signal);
  checkMetadataPointer(gitDir, backlink, join(root, '.git'), 'linked Git backlink');
  if (listed.filter(path => path === root).length !== 1) throw new Error('Git worktree membership could not be verified');
}
