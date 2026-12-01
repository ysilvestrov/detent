import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeContract, sha256 } from '../runtime/contract.js';
import { projectIdFor, type ProjectBinding } from '../runtime/project-record.js';
import { planProtectedGeneration, withProtectedPackageLock } from '../runtime/store.js';
import type { LocalPermissionVerificationRequest } from './local-permissions.js';
import type { LocalCheckoutTarget } from './checkout-journal.js';
import { verifyLocalPermissionTarget } from './local-verification.js';

const owned: string[] = [];
afterEach(() => { for (const path of owned.splice(0)) rmSync(path, { recursive: true, force: true }); });

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-local-verifier-')));
  owned.push(base);
  const root = join(base, 'checkout');
  const dataRoot = join(base, 'protected');
  mkdirSync(root);
  mkdirSync(dataRoot);
  const commandGit = resolve(execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0]!);
  const gitExecutable = process.platform === 'win32' ? join(dirname(dirname(commandGit)), 'bin', 'git.exe') : commandGit;
  execFileSync(gitExecutable, ['init', '--quiet', root]);
  const common = join(root, '.git');
  const identity = lstatSync(common, { bigint: true });
  const binding: ProjectBinding = { mainRoot: root, gitCommonDir: common,
    gitCommonIdentity: { dev: String(identity.dev), ino: String(identity.ino) }, gitExecutable };
  const contents = { 'package.json': Buffer.from(JSON.stringify({ name: '@ysilvestrov/detent', version: '1.2.3' })),
    'dist/cli.js': Buffer.from('export const installed = true;\n') };
  const contract = makeContract('1.2.3', contents);
  const capability = { version: contract.version, digest: contract.digest,
    reviewers: [{ provider: 'anthropic' as const, id: 'claude' as const, executable: gitExecutable, model: 'claude-haiku-5-5' as const }] };
  const plan = planProtectedGeneration(dataRoot, contract);
  const snapshot = { contract, contents };
  return { base, root, dataRoot, gitExecutable, common, binding, contents, capability, plan, snapshot };
}

async function request(f: ReturnType<typeof fixture>, configHash: string | null, phase: LocalCheckoutTarget['phase'] = 'before-config') {
  const published = await withProtectedPackageLock(f.dataRoot, store => store.publishPlanned(f.snapshot, f.plan));
  if (published.status !== 'ok') throw new Error('test runtime publication is busy');
  const generationDirectory = join(f.dataRoot, 'packages', f.capability.version, f.capability.digest, f.plan.generation);
  const registration = join(f.dataRoot, 'projects', projectIdFor(f.binding), 'registration.json');
  const target: LocalCheckoutTarget = { phase, root: f.root, transactionId: '00000000-0000-4000-8000-000000000001', configHash };
  const value: LocalPermissionVerificationRequest = { target, binding: f.binding, capability: f.capability,
    scope: { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable: f.gitExecutable },
    pin: { node: f.gitExecutable, entrypoint: join(generationDirectory, 'dist', 'cli.js'), registration },
    generationDirectory, proposalHash: 'a'.repeat(64) };
  return { value, generation: f.plan.generation };
}

describe('local permission target verification', () => {
  test('verifies a missing before-config image against an ignored untracked path and real generation', async () => {
    const f = fixture();
    writeFileSync(join(f.root, '.gitignore'), '/.codex/config.toml\n');
    mkdirSync(join(f.root, '.codex'));
    const { value, generation } = await request(f, null);
    await expect(verifyLocalPermissionTarget(value, { dataRoot: f.dataRoot, generation })).resolves.toEqual(value.target && {
      kind: 'local-file', root: f.root, transactionId: value.target.transactionId, configHash: null,
    });
  });

  test('rejects a changed observed image', async () => {
    const f = fixture();
    writeFileSync(join(f.root, '.gitignore'), '/.codex/config.toml\n');
    mkdirSync(join(f.root, '.codex'));
    const bytes = Buffer.from('actual');
    writeFileSync(join(f.root, '.codex', 'config.toml'), bytes);
    const { value, generation } = await request(f, sha256(Buffer.from('captured')));
    await expect(verifyLocalPermissionTarget(value, { dataRoot: f.dataRoot, generation })).rejects.toThrow('differ from the captured');
  });

  test('rejects a tracked config', async () => {
    const f = fixture();
    writeFileSync(join(f.root, '.gitignore'), '/.codex/config.toml\n');
    mkdirSync(join(f.root, '.codex'));
    writeFileSync(join(f.root, '.codex', 'config.toml'), 'tracked');
    execFileSync(f.gitExecutable, ['-C', f.root, 'add', '-f', '.codex/config.toml']);
    const { value, generation } = await request(f, sha256(Buffer.from('tracked')));
    await expect(verifyLocalPermissionTarget(value, { dataRoot: f.dataRoot, generation })).rejects.toThrow('tracked or has an index alias');
  });

  test('rejects a path without effective ignore rules', async () => {
    const f = fixture();
    mkdirSync(join(f.root, '.codex'));
    const { value, generation } = await request(f, null);
    await expect(verifyLocalPermissionTarget(value, { dataRoot: f.dataRoot, generation })).rejects.toThrow('not effectively ignored');
  });
});
