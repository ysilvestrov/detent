import { execFileSync } from 'node:child_process';
import { closeSync, cpSync, ftruncateSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import * as gitProcess from '../mcp/git-process.js';
import { gitEnvironment } from '../mcp/registration.js';
import { inspectCheckout } from './binding.js';

const gitExecutable = realpathSync.native(join(execFileSync('git', ['--exec-path'], {
  encoding: 'utf8', env: gitEnvironment(), windowsHide: true,
}).trim(), process.platform === 'win32' ? 'git.exe' : 'git'));
const fixtureRoot = () => realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-install-binding-')));

function git(cwd: string, ...args: string[]): string {
  return execFileSync(gitExecutable, args, { cwd, encoding: 'utf8', env: gitEnvironment(), windowsHide: true });
}

function fixture(layout: 'ordinary' | 'separate' = 'ordinary') {
  const base = fixtureRoot();
  const main = join(base, 'main checkout');
  const common = layout === 'separate' ? join(base, 'external metadata') : join(main, '.git');
  const linked = join(base, 'linked checkout');
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main', ...(layout === 'separate' ? [`--separate-git-dir=${common}`] : []));
  git(main, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '--allow-empty', '-m', 'fixture');
  git(main, 'worktree', 'add', '-q', '-b', 'linked', linked);
  const { dev, ino } = lstatSync(common, { bigint: true });
  const binding = { mainRoot: main, gitCommonDir: common, gitCommonIdentity: { dev: String(dev), ino: String(ino) }, gitExecutable };
  return { base, main, common, linked, binding };
}

function pointGitFile(root: string, metadata: string): void {
  const pointer = openSync(join(root, '.git'), 'r+');
  try {
    ftruncateSync(pointer, 0);
    writeFileSync(pointer, `gitdir: ${metadata}\n`);
  } finally { closeSync(pointer); }
}

afterEach(() => vi.restoreAllMocks());

test('binds a nested main checkout invocation to its native top-level and physical Git metadata', async () => {
  const f = fixture();
  const nested = join(f.main, 'nested');
  mkdirSync(nested);
  await expect(inspectCheckout(nested, gitExecutable)).resolves.toEqual({ root: f.main, binding: f.binding });
});

test('verifies the primary worktree on an ordinary linked-first setup', async () => {
  const f = fixture();
  await expect(inspectCheckout(f.linked, gitExecutable)).resolves.toEqual({ root: f.linked, binding: f.binding });
});

test('binds a separate-git-dir main to the checkout above the regular .git file', async () => {
  const f = fixture('separate');
  await expect(inspectCheckout(f.main, gitExecutable)).resolves.toEqual({ root: f.main, binding: f.binding });
});

test('verifies a known main checkout from a linked separate-git-dir worktree', async () => {
  const f = fixture('separate');
  await expect(inspectCheckout(f.linked, gitExecutable, f.main)).resolves.toEqual({ root: f.linked, binding: f.binding });
});

test('directs a linked-first separate-git-dir setup to the main checkout', async () => {
  const f = fixture('separate');
  await expect(inspectCheckout(f.linked, gitExecutable)).rejects.toThrow(/run.*from the main checkout/i);
});

test('rejects a linked checkout in a different repository from the known main', async () => {
  const sameProject = fixture('separate');
  const foreign = fixture('separate');
  await expect(inspectCheckout(foreign.linked, gitExecutable, sameProject.main)).rejects.toThrow(/main checkout identity/i);
});

test('rejects a moved linked checkout without its own worktree list entry', async () => {
  const f = fixture();
  const moved = join(f.base, 'moved checkout');
  renameSync(f.linked, moved);
  await expect(inspectCheckout(moved, gitExecutable)).rejects.toThrow(/worktree membership/i);
});

test('rejects a bare repository', async () => {
  const base = fixtureRoot();
  git(base, 'init', '-q', '--bare');
  await expect(inspectCheckout(base, gitExecutable)).rejects.toThrow(/work tree/i);
});

test('rejects a working directory alias', async () => {
  const f = fixture();
  const alias = join(f.base, 'alias');
  symlinkSync(f.linked, alias, 'junction');
  await expect(inspectCheckout(alias, gitExecutable)).rejects.toThrow(/native canonical/i);
});

test('refuses a PATH lookup for a Git executable', async () => {
  const f = fixture();
  await expect(inspectCheckout(f.main, 'git')).rejects.toThrow(/Git executable.*absolute/i);
});

test('rejects a hard-linked main .git file', async () => {
  const f = fixture('separate');
  linkSync(join(f.main, '.git'), join(f.base, 'gitfile-alias'));
  await expect(inspectCheckout(f.main, gitExecutable)).rejects.toThrow(/main .git.*canonical/i);
});

test('rejects a separate-git-dir pointer through a metadata junction', async () => {
  const f = fixture('separate');
  const alias = join(f.base, 'metadata alias');
  symlinkSync(f.common, alias, 'junction');
  pointGitFile(f.main, alias);
  await expect(inspectCheckout(f.main, gitExecutable)).rejects.toThrow(/native canonical/i);
});

test('rejects a linked checkout pointer through a metadata junction', async () => {
  const f = fixture();
  const gitDir = git(f.linked, 'rev-parse', '--absolute-git-dir').trim();
  const alias = join(gitDir, '..', 'metadata alias');
  symlinkSync(gitDir, alias, 'junction');
  pointGitFile(f.linked, alias);
  await expect(inspectCheckout(f.linked, gitExecutable)).rejects.toThrow(/native canonical/i);
});

test('rejects a linked commondir pointer through a metadata junction', async () => {
  const f = fixture();
  const gitDir = git(f.linked, 'rev-parse', '--absolute-git-dir').trim();
  const alias = join(f.base, 'common metadata alias');
  symlinkSync(f.common, alias, 'junction');
  writeFileSync(join(gitDir, 'commondir'), `${relative(gitDir, alias)}\n`);
  await expect(inspectCheckout(f.linked, gitExecutable)).rejects.toThrow(/commondir pointer.*native canonical/i);
});

test('rejects a hard-linked commondir file even when its Git metadata target is canonical', async () => {
  const f = fixture();
  const gitDir = git(f.linked, 'rev-parse', '--absolute-git-dir').trim();
  linkSync(join(gitDir, 'commondir'), join(f.base, 'commondir-alias'));
  await expect(inspectCheckout(f.linked, gitExecutable)).rejects.toThrow(/commondir.*regular single-link/i);
});

test('accepts a relative .git pointer to the same canonical separate metadata', async () => {
  const f = fixture('separate');
  pointGitFile(f.main, join('..', 'external metadata'));
  await expect(inspectCheckout(f.main, gitExecutable)).resolves.toEqual({ root: f.main, binding: f.binding });
});

test('reports a new physical identity when metadata has been replaced at the same path', async () => {
  const f = fixture();
  const retained = join(f.base, 'retained metadata');
  renameSync(f.common, retained);
  cpSync(retained, f.common, { recursive: true });
  const { dev, ino } = lstatSync(f.common, { bigint: true });
  const replaced = { dev: String(dev), ino: String(ino) };
  expect(replaced).not.toEqual(f.binding.gitCommonIdentity);
  await expect(inspectCheckout(f.main, gitExecutable)).resolves.toEqual({
    root: f.main, binding: { ...f.binding, gitCommonIdentity: replaced },
  });
});

test('rejects physical replacement after running the membership check', async () => {
  const f = fixture();
  const retained = join(f.base, 'retained metadata');
  const replacement = join(f.base, 'replacement metadata');
  cpSync(f.common, replacement, { recursive: true });
  const exec = gitProcess.execGitFile;
  vi.spyOn(gitProcess, 'execGitFile').mockImplementation(async (...args) => {
    const result = await exec(...args);
    if (args[1].includes('--porcelain')) {
      renameSync(f.common, retained);
      renameSync(replacement, f.common);
    }
    return result;
  });
  await expect(inspectCheckout(f.linked, gitExecutable)).rejects.toThrow(/metadata identity.*changed/i);
});
