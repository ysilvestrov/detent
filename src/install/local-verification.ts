import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { checkedNativePath } from '../mcp/git-metadata.js';
import { execGitFile } from '../mcp/git-process.js';
import { gitEnvironment } from '../mcp/registration.js';
import type { ProjectBinding } from '../runtime/project-record.js';
import { sha256 } from '../runtime/contract.js';
import { projectRegistrationPath } from '../runtime/project-writer.js';
import { verifyProtectedGeneration } from '../runtime/store.js';
import type { LocalPermissionVerificationRequest } from './local-permissions.js';
import type { LocalCheckoutTarget, LocalCheckoutVerification } from './checkout-journal.js';
import { inspectCheckout } from './binding.js';

export type LocalVerificationContext = Readonly<{
  dataRoot: string;
  generation: string;
}>;

function sameBinding(a: ProjectBinding, b: ProjectBinding): boolean {
  return a.mainRoot === b.mainRoot && a.gitCommonDir === b.gitCommonDir && a.gitExecutable === b.gitExecutable
    && a.gitCommonIdentity.dev === b.gitCommonIdentity.dev && a.gitCommonIdentity.ino === b.gitCommonIdentity.ino;
}

function assertNoAliases(root: string): void {
  let parent = root;
  for (const component of ['.codex', 'config.toml']) {
    let names: string[];
    try { names = readdirSync(parent); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && component === '.codex') return;
      throw error;
    }
    const matches = names.filter(name => name.toLocaleLowerCase('en-US') === component.toLocaleLowerCase('en-US'));
    if (matches.length > 1 || (matches.length === 1 && matches[0] !== component)) {
      throw new Error('case-variant local config path is ambiguous');
    }
    if (matches.length === 0) return;
    parent = join(parent, component);
    checkedNativePath(parent, 'local config path ancestor');
  }
}

function readCanonicalFile(path: string): Buffer | null {
  let before;
  try { before = lstatSync(path, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  if (!before.isFile() || before.nlink !== 1n) throw new Error('local config must be a regular single-link file');
  checkedNativePath(path, 'local config');
  const bytes = readFileSync(path);
  const after = lstatSync(path, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || !after.isFile() || after.nlink !== 1n) {
    throw new Error('local config identity changed during verification');
  }
  return bytes;
}

async function git(request: LocalPermissionVerificationRequest, args: string[]): Promise<Buffer> {
  return execGitFile(request.binding.gitExecutable, ['-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false', ...args], {
    cwd: request.target.root, env: gitEnvironment(), maxBuffer: 1024 * 1024, timeout: 5000,
  });
}

async function assertUntrackedAndIgnored(request: LocalPermissionVerificationRequest): Promise<void> {
  // icase catches case variants even on case-sensitive filesystems. Any index entry
  // in this namespace makes ownership ambiguous for the local installer.
  const listed = await git(request, ['ls-files', '--cached', '-z', '--', ':(icase,literal).codex/config.toml']);
  if (listed.length !== 0) throw new Error('local config path is tracked or has an index alias');
  try {
    await git(request, ['check-ignore', '--no-index', '--quiet', '--', '.codex/config.toml']);
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) throw new Error('local config is not effectively ignored');
    throw error;
  }
}

/**
 * Produce the journal's local-file proof only after reading the exact checkout,
 * protected generation and config image. Static policy support and the overall
 * journal image remain the caller's separate responsibilities.
 */
export async function verifyLocalPermissionTarget(
  request: LocalPermissionVerificationRequest & { target: LocalCheckoutTarget },
  context: LocalVerificationContext,
): Promise<LocalCheckoutVerification> {
  const { target } = request;
  checkedNativePath(target.root, 'checkout root');
  const inspected = await inspectCheckout(target.root, request.binding.gitExecutable, request.binding.mainRoot);
  if (inspected.root !== target.root || !sameBinding(inspected.binding, request.binding)) {
    throw new Error('checkout binding differs from the proposed local permission binding');
  }
  assertNoAliases(target.root);
  await assertUntrackedAndIgnored(request);

  const configPath = join(target.root, '.codex', 'config.toml');
  const bytes = readCanonicalFile(configPath);
  if (bytes === null) {
    if (target.phase !== 'before-config' || target.configHash !== null) {
      throw new Error('local config is missing from the captured journal image');
    }
  } else if (target.configHash === null || sha256(bytes) !== target.configHash) {
    throw new Error('local config bytes differ from the captured journal image');
  }

  const generationDirectory = verifyProtectedGeneration(context.dataRoot, request.capability, context.generation);
  const expectedEntrypoint = join(generationDirectory, 'dist', 'cli.js');
  if (generationDirectory !== request.generationDirectory || request.pin.entrypoint !== expectedEntrypoint
    || request.pin.node !== request.scope.nodeExecutable
    || request.pin.registration !== projectRegistrationPath(context.dataRoot, request.binding)) {
    throw new Error('local runtime pin differs from the verified protected generation');
  }
  return { kind: 'local-file', root: target.root, transactionId: target.transactionId, configHash: target.configHash };
}
