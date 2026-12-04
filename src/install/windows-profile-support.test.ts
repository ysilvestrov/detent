import { afterEach, describe, expect, test } from 'vitest';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { makeContract, sha256 } from '../runtime/contract.js';
import { projectIdFor, type ProjectBinding } from '../runtime/project-record.js';
import { withProtectedPackageLock } from '../runtime/store.js';
import { checkWindowsWorkspaceSupportWithEvidence, type WindowsWorkspaceSupportInput, type WindowsWorkspaceSupportEvidence } from './windows-profile-support.js';

const fixtures: string[] = [];
const windows = process.platform === 'win32';
const supportedCodexVersion = '0.166.0';
const digest = (path: string) => sha256(requireBytes(path));
function requireBytes(path: string) { return readFileSync(path); }

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-profile-support-')));
  fixtures.push(base);
  const root = join(base, 'repo');
  const gitCommonDir = join(root, '.git');
  const localAppDataRoot = join(base, 'profile', 'AppData', 'Local');
  const dataRoot = join(localAppDataRoot, 'detent');
  const tempRoot = join(base, 'separate-temp');
  const binaryRoot = join(base, 'Program Files', 'tools');
  mkdirSync(gitCommonDir, { recursive: true }); mkdirSync(join(root, '.codex'));
  mkdirSync(localAppDataRoot, { recursive: true }); mkdirSync(tempRoot); mkdirSync(binaryRoot, { recursive: true });
  const gitStat = lstatSync(gitCommonDir, { bigint: true });
  const gitExecutable = join(binaryRoot, 'git.exe');
  const nodeExecutable = join(binaryRoot, 'node.exe');
  const reviewerExecutable = join(binaryRoot, 'claude.exe');
  const codexExecutable = join(binaryRoot, 'codex.exe');
  for (const [path, content] of [[gitExecutable, 'inert git'], [nodeExecutable, 'inert node'],
    [reviewerExecutable, 'inert reviewer'], [codexExecutable, 'inert codex']] as const) writeFileSync(path, content);
  const binding: ProjectBinding = { mainRoot: root, gitCommonDir,
    gitCommonIdentity: { dev: String(gitStat.dev), ino: String(gitStat.ino) }, gitExecutable };
  const version = '0.5.0'; const runtimeDigest = 'a'.repeat(64); const generation = '00000000-0000-4000-8000-000000000001';
  const generationDirectory = join(dataRoot, 'packages', version, runtimeDigest, generation);
  const entrypoint = join(generationDirectory, 'dist', 'cli.js');
  const registration = join(dataRoot, 'projects', projectIdFor(binding), 'registration.json');
  const input: WindowsWorkspaceSupportInput = { phase: 'planned', host: 'codex-cli', profileAssumption: 'workspace',
    knownManagedDeny: 'unknown', cwd: root, mainRoot: root, gitCommonDir, binding,
    localAppDataRoot, dataRoot, runtime: { version, digest: runtimeDigest, generation }, generationDirectory,
    entrypoint, registration, nodeExecutable, gitExecutable, reviewerExecutable, codexExecutable,
    registeredCheckoutRoots: [root], knownGitRoots: [gitCommonDir], knownTempRoots: [tempRoot] };
  const evidence: WindowsWorkspaceSupportEvidence = { codexVersion: supportedCodexVersion,
    codexSha256: digest(codexExecutable), nodeSha256: digest(nodeExecutable), gitSha256: digest(gitExecutable), reviewerSha256: digest(reviewerExecutable) };
  return { base, root, localAppDataRoot, dataRoot, tempRoot, binaryRoot, input, evidence,
    nodeExecutable, gitExecutable, reviewerExecutable, codexExecutable };
}

afterEach(() => { for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe('Windows workspace static support', () => {
  test.skipIf(!windows)('allows a canonical planned candidate with absent protected targets and absent config', () => {
    const f = fixture();
    rmSync(f.dataRoot, { recursive: true, force: true });

    const result = checkWindowsWorkspaceSupportWithEvidence(f.input, f.evidence);

    expect(result).toEqual({ kind: 'candidate-verified', evidence: 'windows-workspace-static-paths', nativeProtectionVerified: false });
    expect(existsSync(f.dataRoot)).toBe(false);
  });

  test.skipIf(!windows)('verifies the exact package generation after publication without executing it', async () => {
    const f = fixture();
    mkdirSync(f.dataRoot, { recursive: true });
    const contents = { 'package.json': Buffer.from(JSON.stringify({ name: '@ysilvestrov/detent', version: f.input.runtime.version })),
      'dist/cli.js': Buffer.from('export const inert = true;\n') };
    const contract = makeContract(f.input.runtime.version, contents);
    const published = await withProtectedPackageLock(f.dataRoot, store => store.publishPlanned({ contract, contents },
      { kind: 'publish', previousGeneration: null, generation: f.input.runtime.generation }));
    if (published.status !== 'ok') throw new Error('test package lock is busy');
    const generationDirectory = join(f.dataRoot, 'packages', contract.version, contract.digest, f.input.runtime.generation);
    const input = { ...f.input, phase: 'published' as const,
      runtime: { ...f.input.runtime, digest: contract.digest }, generationDirectory,
      entrypoint: join(generationDirectory, 'dist', 'cli.js') };

    const result = checkWindowsWorkspaceSupportWithEvidence(input, f.evidence);

    expect(result.kind).toBe('candidate-verified');
  });

  test.skipIf(!windows)('requires an existing ordinary .codex directory even when config is absent', () => {
    const f = fixture();
    rmSync(join(f.root, '.codex'), { recursive: true, force: true });

    const result = checkWindowsWorkspaceSupportWithEvidence(f.input, f.evidence);

    expect(result).toMatchObject({ kind: 'needs-action' });
    if (result.kind === 'needs-action') expect(result.reason).toMatch(/\.codex.*exist/i);
  });

  test.skipIf(windows)('declines static support on non-Windows hosts', () => {
    const f = fixture();

    expect(checkWindowsWorkspaceSupportWithEvidence(f.input, f.evidence)).toEqual({
      kind: 'needs-action', reason: 'Windows workspace support is available only on Windows',
    });
  });

  test.each(['unknown-host', 'unknown-profile', 'known-deny'] as const)('fails closed for %s', item => {
    const f = fixture();
    const input = item === 'unknown-host' ? { ...f.input, host: 'unknown' as const }
      : item === 'unknown-profile' ? { ...f.input, profileAssumption: 'unknown' as const }
        : item === 'known-deny' ? { ...f.input, knownManagedDeny: 'deny' as const } : f.input;
    const result = checkWindowsWorkspaceSupportWithEvidence(input, f.evidence);

    expect(result.kind).toBe('needs-action');
  });

  test.skipIf(!windows)('rejects a Codex executable that differs from the reviewed checksum', () => {
    const f = fixture();

    expect(checkWindowsWorkspaceSupportWithEvidence(f.input, { ...f.evidence, codexSha256: 'f'.repeat(64) })).toEqual({
      kind: 'needs-action', reason: 'Codex CLI 0.166.0 checksum does not match the reviewed release',
    });
  });

  test.each(['version', 'digest', 'generation'] as const)('rejects malformed runtime %s before path construction', field => {
    const f = fixture();
    const runtime = field === 'version' ? { ...f.input.runtime, version: '../escape' }
      : field === 'digest' ? { ...f.input.runtime, digest: '../escape' }
        : { ...f.input.runtime, generation: '../escape' };

    const result = checkWindowsWorkspaceSupportWithEvidence({ ...f.input, runtime }, f.evidence);

    expect(result).toMatchObject({ kind: 'needs-action' });
    if (result.kind === 'needs-action') expect(result.reason).toMatch(/invalid.*version.*digest.*generation/i);
  });

  test.skipIf(!windows).each(['checkout', 'temporary'] as const)('rejects protected paths below a %s root', kind => {
    const f = fixture();
    const unsafeDataRoot = join(kind === 'checkout' ? f.root : f.tempRoot, 'nested-data', 'detent');
    const localAppDataRoot = dirname(unsafeDataRoot);
    mkdirSync(localAppDataRoot, { recursive: true });
    const input = { ...f.input, dataRoot: unsafeDataRoot, localAppDataRoot,
      generationDirectory: join(unsafeDataRoot, 'packages', f.input.runtime.version, f.input.runtime.digest, f.input.runtime.generation),
      entrypoint: join(unsafeDataRoot, 'packages', f.input.runtime.version, f.input.runtime.digest, f.input.runtime.generation, 'dist', 'cli.js'),
      registration: join(unsafeDataRoot, 'projects', projectIdFor(f.input.binding), 'registration.json') };

    const result = checkWindowsWorkspaceSupportWithEvidence(input, f.evidence);

    expect(result.kind).toBe('needs-action');
  });

  test.skipIf(!windows)('rejects protected paths inside any registered checkout, including an offline sibling', () => {
    const f = fixture();
    const sibling = join(f.base, 'other-repo'); mkdirSync(join(sibling, '.git'), { recursive: true });
    const unsafeDataRoot = join(sibling, 'AppData', 'Local', 'detent');
    const localAppDataRoot = dirname(unsafeDataRoot);
    mkdirSync(localAppDataRoot, { recursive: true });
    const input = { ...f.input, dataRoot: unsafeDataRoot, localAppDataRoot,
      registeredCheckoutRoots: [...f.input.registeredCheckoutRoots, sibling],
      generationDirectory: join(unsafeDataRoot, 'packages', f.input.runtime.version, f.input.runtime.digest, f.input.runtime.generation),
      entrypoint: join(unsafeDataRoot, 'packages', f.input.runtime.version, f.input.runtime.digest, f.input.runtime.generation, 'dist', 'cli.js'),
      registration: join(unsafeDataRoot, 'projects', projectIdFor(f.input.binding), 'registration.json') };

    const result = checkWindowsWorkspaceSupportWithEvidence(input, f.evidence);

    expect(result.kind).toBe('needs-action');
  });

  test.skipIf(!windows)('rejects a hard-linked executable', () => {
    const f = fixture();
    const alias = join(f.binaryRoot, 'node-copy.exe'); linkSync(f.nodeExecutable, alias);
    const input = { ...f.input, nodeExecutable: alias };
    const evidence = { ...f.evidence, nodeSha256: digest(alias) };

    const result = checkWindowsWorkspaceSupportWithEvidence(input, evidence);

    expect(result.kind).toBe('needs-action');
  });

  test.skipIf(!windows)('rejects a case-aliased native executable path', () => {
    const f = fixture();
    const alias = f.nodeExecutable.replace('node.exe', 'NODE.EXE');

    const result = checkWindowsWorkspaceSupportWithEvidence({ ...f.input, nodeExecutable: alias }, f.evidence);

    expect(result.kind).toBe('needs-action');
  });
});
