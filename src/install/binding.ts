import { lstatSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { canonicalGitPath, canonicalWorktreeList, checkedNativePath, checkMainCheckout, checkWorktreeMetadata, commonMetadataIdentity } from '../mcp/git-metadata.js';
import { execGitFile } from '../mcp/git-process.js';
import { gitEnvironment } from '../mcp/registration.js';
import type { ProjectBinding } from '../runtime/project-record.js';

function contains(parent: string, path: string): boolean {
  const child = relative(parent, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`);
}

/** Discovery for trusted setup. The caller supplies the verified executable and any saved main root. */
export async function inspectCheckout(cwd: string, gitExecutable: string, knownMainRoot?: string): Promise<{ root: string; binding: ProjectBinding }> {
  checkedNativePath(cwd, 'working directory');
  const gitStat = lstatSync(checkedNativePath(gitExecutable, 'Git executable'));
  if (!gitStat.isFile() || gitStat.nlink !== 1) throw new Error('Git executable must be a canonical regular file without links');

  const git = (directory: string, args: string[]) => execGitFile(gitExecutable, ['-c', 'protocol.allow=never', ...args], {
    cwd: directory, env: gitEnvironment(), maxBuffer: 1024 * 1024, timeout: 5000,
  });
  const common = await canonicalGitPath(git, cwd, '--git-common-dir');
  const before = await commonMetadataIdentity(common);
  const root = await canonicalGitPath(git, cwd, '--show-toplevel');
  const gitDir = await canonicalGitPath(git, cwd, '--absolute-git-dir');
  if (!contains(root, cwd)) throw new Error('working directory is outside the Git checkout');
  const linked = gitDir !== common;
  const listed = await canonicalWorktreeList(git, root);
  const primary = listed[0];
  if (!primary || (linked && !listed.includes(root))) throw new Error('Git worktree membership could not be verified');

  if (linked && primary === common && knownMainRoot === undefined) {
    throw new Error('For a separate Git directory, run setup from the main checkout first');
  }
  const mainRoot = knownMainRoot ?? (linked ? primary : root);
  await checkMainCheckout(git, mainRoot, common);
  await checkWorktreeMetadata(root, mainRoot, gitDir, common, listed);
  if (contains(root, gitExecutable) || contains(mainRoot, gitExecutable)) throw new Error('Git executable is inside a checkout');
  const after = await commonMetadataIdentity(common);
  if (before.dev !== after.dev || before.ino !== after.ino) throw new Error('Git common directory metadata identity changed during checkout discovery');
  return { root, binding: { mainRoot, gitCommonDir: common, gitCommonIdentity: after, gitExecutable } };
}
