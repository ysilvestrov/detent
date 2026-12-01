import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { type ProjectBinding, projectIdFor } from '../runtime/project-record.js';
import { verifyProtectedGeneration } from '../runtime/store.js';

const CODEX_VERSION = '0.166.0';
const MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/u;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?(?:\+[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/u;
const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

/** Review-pinned Windows candidate identities from the P-11/P-12 evidence. */
export const WINDOWS_WORKSPACE_SUPPORT_EVIDENCE: WindowsWorkspaceSupportEvidence = Object.freeze({
  codexVersion: CODEX_VERSION,
  codexSha256: '9d563ee4e0441ff9d59d612013e0460ddf8e5709735c2d9f6b98b7ef8ca4eb42',
  nodeSha256: '1c63f1417e2e26d83ca9a9ec1d548524ab1305bc7209d90ebca56257ff0d84ed',
  gitSha256: '20d0dde30a65afb6e5810a883700a94dcd77fbf3b44b32868d45bf7c9b30137c',
  reviewerSha256: '26b01ec22df2c17ac7f5703aa547d36706e8d58412136ced0344a8ced4d86038',
});

export type WindowsWorkspaceSupportEvidence = Readonly<{
  codexVersion: string;
  codexSha256: string;
  nodeSha256: string;
  gitSha256: string;
  reviewerSha256: string;
}>;

export type WindowsWorkspaceSupportInput = Readonly<{
  phase: 'planned' | 'published';
  host: 'codex-cli' | 'codex-desktop' | 'ide' | 'unknown';
  profileAssumption: 'workspace' | 'custom' | 'unknown';
  knownManagedDeny: 'none' | 'deny' | 'unknown';
  /** Current canonical checkout root (the local project whose config is targeted). */
  cwd: string;
  mainRoot: string;
  gitCommonDir: string;
  binding: ProjectBinding;
  localAppDataRoot: string;
  dataRoot: string;
  runtime: Readonly<{ version: string; digest: string; generation: string }>;
  generationDirectory: string;
  entrypoint: string;
  registration: string;
  nodeExecutable: string;
  gitExecutable: string;
  reviewerExecutable: string;
  codexExecutable: string;
  registeredCheckoutRoots: readonly string[];
  knownGitRoots: readonly string[];
  knownTempRoots: readonly string[];
}>;

export type WindowsWorkspaceSupportResult =
  | Readonly<{ kind: 'candidate-verified'; evidence: 'windows-workspace-static-paths'; nativeProtectionVerified: false }>
  | Readonly<{ kind: 'needs-action'; reason: string }>;

function fail(reason: string): never { throw new Error(reason); }
function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
const lowerPath = (path: string): string => win32.normalize(path).toLocaleLowerCase('en-US');

function ordinaryWindowsPath(path: string, label: string): string[] {
  if (process.platform !== 'win32') fail('Windows workspace support is available only on Windows');
  if (!win32.isAbsolute(path) || win32.normalize(path) !== path || !/^[A-Za-z]:\\/u.test(path) || path.startsWith('\\\\')) {
    fail(`${label} must be an ordinary absolute Windows path`);
  }
  const root = win32.parse(path).root;
  const components = path.slice(root.length).split('\\');
  if (components.some(part => part === '' || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/u.test(part)
    || /[ .]$/u.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) {
    fail(`${label} contains a nonordinary Windows path component`);
  }
  return components;
}

type FileCheck = { exists: true; stat: ReturnType<typeof lstatSync> } | { exists: false };
function inspectCanonicalPath(path: string, label: string, final: 'file' | 'directory', allowMissing: boolean): FileCheck {
  ordinaryWindowsPath(path, label);
  const root = win32.parse(path).root;
  let current = root;
  if (realpathSync.native(root) !== root) fail(`${label} has a noncanonical volume root`);
  const parts = path.slice(root.length).split('\\');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let stat;
    try { stat = lstatSync(current, { bigint: true }); }
    catch (error) {
      if (missing(error) && allowMissing) return { exists: false };
      if (missing(error)) fail(`${label} or one of its ancestors is missing`);
      throw error;
    }
    if (stat.dev < 0n || stat.ino <= 0n || stat.isSymbolicLink() || realpathSync.native(current) !== current) {
      fail(`${label} has a symbolic, reparse, or noncanonical path component`);
    }
    const last = index === parts.length - 1;
    if (!last && !stat.isDirectory()) fail(`${label} has a nondirectory ancestor`);
    if (last) {
      if (final === 'directory' && !stat.isDirectory()) fail(`${label} is not an ordinary directory`);
      if (final === 'file' && (!stat.isFile() || stat.nlink !== 1n)) fail(`${label} is not a regular single-link file`);
      return { exists: true, stat };
    }
  }
  return fail(`${label} is not a file or directory path`);
}

function safeTargetPath(path: string, label: string, final: 'file' | 'directory'): boolean {
  return inspectCanonicalPath(path, label, final, true).exists;
}

function inside(root: string, path: string): boolean {
  const relative = win32.relative(lowerPath(root), lowerPath(path));
  return relative === '' || (!win32.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\'));
}

function pathHash(path: string, expected: string, label: string): void {
  const check = inspectCanonicalPath(path, label, 'file', false);
  if (!check.exists) fail(`${label} is missing`);
  const initial = lstatSync(path, { bigint: true });
  if (initial.size > BigInt(MAX_EXECUTABLE_BYTES)) fail(`${label} exceeds the checksum size limit`);
  const fd = openSync(path, 'r');
  const hash = createHash('sha256');
  let total = 0;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== initial.dev || opened.ino !== initial.ino || !opened.isFile() || opened.nlink !== 1n) {
      fail(`${label} changed before checksum`);
    }
    const chunk = Buffer.alloc(128 * 1024);
    while (true) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += read;
      if (total > MAX_EXECUTABLE_BYTES) fail(`${label} exceeds the checksum size limit`);
      hash.update(chunk.subarray(0, read));
    }
    const after = fstatSync(fd, { bigint: true });
    const currentPath = lstatSync(path, { bigint: true });
    if (opened.dev !== after.dev || opened.ino !== after.ino || opened.size !== after.size
      || opened.mtimeNs !== after.mtimeNs || opened.ctimeNs !== after.ctimeNs
      || currentPath.dev !== opened.dev || currentPath.ino !== opened.ino || currentPath.nlink !== 1n
      || realpathSync.native(path) !== path) fail(`${label} changed during checksum`);
  } finally { closeSync(fd); }
  if (hash.digest('hex') !== expected) fail(`${label} checksum does not match the reviewed release`);
}

function assertRuntimeIdentity(runtime: WindowsWorkspaceSupportInput['runtime']): void {
  if (!VERSION.test(runtime.version) || !HASH.test(runtime.digest) || !UUID_V4.test(runtime.generation)) {
    fail('protected runtime identity contains an invalid version, digest, or generation');
  }
}

function assertWorkspaceConfigDirectory(root: string): void {
  const names = readdirSync(root).filter(name => name.toLocaleLowerCase('en-US') === '.codex');
  if (names.length !== 1 || names[0] !== '.codex') fail('the exact .codex directory must exist without case aliases');
  const configDirectory = join(root, '.codex');
  inspectCanonicalPath(configDirectory, 'project .codex directory', 'directory', false);
  const configNames = readdirSync(configDirectory).filter(name => name.toLocaleLowerCase('en-US') === 'config.toml');
  if (configNames.length > 1 || (configNames.length === 1 && configNames[0] !== 'config.toml')) {
    fail('project config.toml has a case alias');
  }
  if (configNames.length === 1) inspectCanonicalPath(join(configDirectory, 'config.toml'), 'project config.toml', 'file', false);
}

function assertNotWritableRoot(path: string, label: string, roots: readonly string[]): void {
  for (const root of roots) {
    ordinaryWindowsPath(root, 'known writable root');
    if (inside(root, path)) fail(`${label} is inside a checkout, Git, or temporary writable root`);
  }
}

function check(input: WindowsWorkspaceSupportInput, evidence: WindowsWorkspaceSupportEvidence): WindowsWorkspaceSupportResult {
  try {
    if (input.host !== 'codex-cli') fail('only the version-pinned Codex CLI candidate is supported');
    if (input.profileAssumption !== 'workspace') fail('the built-in :workspace profile must be the operator assumption');
    if (input.knownManagedDeny === 'deny') fail('a known applicable managed deny takes precedence over project approval');
    if (input.binding.mainRoot !== input.mainRoot || input.binding.gitCommonDir !== input.gitCommonDir
      || input.binding.gitExecutable !== input.gitExecutable) fail('project binding differs from the selected local paths');
    if (evidence.codexVersion !== CODEX_VERSION || ![evidence.codexSha256, evidence.nodeSha256, evidence.gitSha256, evidence.reviewerSha256].every(hash => HASH.test(hash))) {
      fail('reviewed Windows candidate identities are invalid or unsupported');
    }
    assertRuntimeIdentity(input.runtime);

    inspectCanonicalPath(input.cwd, 'current checkout', 'directory', false);
    inspectCanonicalPath(input.mainRoot, 'main checkout', 'directory', false);
    const common = inspectCanonicalPath(input.gitCommonDir, 'Git common directory', 'directory', false);
    if (!common.exists) fail('Git common directory is missing');
    const commonIdentity = common.stat;
    if (!commonIdentity || commonIdentity.dev.toString() !== input.binding.gitCommonIdentity.dev
      || commonIdentity.ino.toString() !== input.binding.gitCommonIdentity.ino) fail('Git common directory identity differs from the trusted binding');
    const checkoutRoots = [...new Set([input.mainRoot, ...input.registeredCheckoutRoots].map(lowerPath))];
    if (!checkoutRoots.includes(lowerPath(input.cwd))) fail('current checkout is not in the protected worktree inventory');
    for (const root of input.registeredCheckoutRoots) {
      ordinaryWindowsPath(root, 'registered checkout root');
      safeTargetPath(root, 'registered checkout root', 'directory');
    }
    for (const root of input.knownGitRoots) safeTargetPath(root, 'known Git root', 'directory');
    for (const root of input.knownTempRoots) inspectCanonicalPath(root, 'known temporary root', 'directory', false);
    assertWorkspaceConfigDirectory(input.cwd);

    inspectCanonicalPath(input.localAppDataRoot, 'local application data root', 'directory', false);
    if (input.dataRoot !== join(input.localAppDataRoot, 'detent')) fail('protected data root is not the canonical local Detent child');
    const expectedGenerationDirectory = join(input.dataRoot, 'packages', input.runtime.version, input.runtime.digest, input.runtime.generation);
    if (input.generationDirectory !== expectedGenerationDirectory
      || input.entrypoint !== join(expectedGenerationDirectory, 'dist', 'cli.js')) {
      fail('protected runtime paths do not match the exact package generation pin');
    }
    const expectedRegistration = join(input.dataRoot, 'projects', projectIdFor(input.binding), 'registration.json');
    if (input.registration !== expectedRegistration) fail('protected registration path does not match the project binding');
    inspectCanonicalPath(input.dataRoot, 'protected data root', 'directory', true);
    safeTargetPath(input.generationDirectory, 'protected generation directory', 'directory');
    safeTargetPath(input.entrypoint, 'protected runtime entrypoint', 'file');
    safeTargetPath(dirname(input.registration), 'protected registration directory', 'directory');
    safeTargetPath(input.registration, 'protected registration file', 'file');

    const writableRoots = [...input.registeredCheckoutRoots, input.mainRoot, input.gitCommonDir,
      ...input.knownGitRoots, ...input.knownTempRoots];
    for (const [path, label] of [
      [input.dataRoot, 'protected data root'], [input.generationDirectory, 'protected generation directory'],
      [input.entrypoint, 'protected runtime entrypoint'], [dirname(input.registration), 'protected registration directory'],
      [input.registration, 'protected registration file'], [input.nodeExecutable, 'protected Node executable'],
      [input.gitExecutable, 'Git executable'], [input.reviewerExecutable, 'reviewer executable'], [input.codexExecutable, 'Codex executable'],
    ] as const) assertNotWritableRoot(path, label, writableRoots);

    pathHash(input.nodeExecutable, evidence.nodeSha256, 'Node executable');
    pathHash(input.gitExecutable, evidence.gitSha256, 'Git executable');
    pathHash(input.reviewerExecutable, evidence.reviewerSha256, 'reviewer executable');
    pathHash(input.codexExecutable, evidence.codexSha256, 'Codex CLI 0.166.0');

    let generationExists = false;
    try { generationExists = lstatSync(input.generationDirectory).isDirectory(); }
    catch (error) { if (!missing(error)) throw error; }
    if (input.phase === 'published' && !generationExists) fail('protected runtime generation is not published');
    if (generationExists) {
      const checked = verifyProtectedGeneration(input.dataRoot, { version: input.runtime.version, digest: input.runtime.digest }, input.runtime.generation);
      if (checked !== input.generationDirectory) fail('protected generation path differs from the verified runtime');
    }
    return { kind: 'candidate-verified', evidence: 'windows-workspace-static-paths', nativeProtectionVerified: false };
  } catch (error) {
    return { kind: 'needs-action', reason: errorText(error) };
  }
}

/** Static compatibility only; it is not evidence that the current host applied this profile. */
export function checkWindowsWorkspaceSupport(input: WindowsWorkspaceSupportInput): WindowsWorkspaceSupportResult {
  return check(input, WINDOWS_WORKSPACE_SUPPORT_EVIDENCE);
}

/** @internal Synthetic evidence seam for isolated tests; production uses the reviewed constant above. */
export function checkWindowsWorkspaceSupportWithEvidence(input: WindowsWorkspaceSupportInput,
  evidence: WindowsWorkspaceSupportEvidence): WindowsWorkspaceSupportResult {
  return check(input, evidence);
}
