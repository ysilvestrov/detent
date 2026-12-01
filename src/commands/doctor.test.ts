import { afterEach, describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { LocalCheckoutTarget, LocalCheckoutVerification } from '../install/checkout-journal.js';
import { applyCheckoutJournal, verifyAndActivateCheckoutJournal, type CheckoutEdit } from '../install/checkout-journal.js';
import { type InstallHost } from '../install/args.js';
import { projectRegistrationPath, withProjectWriter } from '../runtime/project-writer.js';
import { makeContract, sha256 } from '../runtime/contract.js';
import { planProtectedGeneration, withProtectedPackageLock } from '../runtime/store.js';
import type { ProjectBinding, Scope } from '../runtime/project-record.js';
import type { ProtectedCapability } from '../mcp/registration.js';
import { doctorLocalPermissions } from './doctor.js';

const fixtures: string[] = [];
const version = '1.2.3';
const consent = { source: 'interactive-user', operatorAssumption: ':workspace' } as const;
const grant = 'approval_mode = "approve"\n';

async function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-doctor-')));
  fixtures.push(base);
  const root = join(base, 'repo');
  const dataRoot = join(base, 'protected');
  mkdirSync(root); mkdirSync(dataRoot);
  const gitOutput = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/u)[0]!;
  const gitExecutable = process.platform === 'win32' ? join(dirname(dirname(gitOutput)), 'bin', 'git.exe') : resolve(gitOutput);
  execFileSync(gitExecutable, ['init', '--quiet', root]);
  const gitCommonDir = join(root, '.git');
  const gitStat = lstatSync(gitCommonDir, { bigint: true });
  const binding: ProjectBinding = { mainRoot: root, gitCommonDir,
    gitCommonIdentity: { dev: String(gitStat.dev), ino: String(gitStat.ino) }, gitExecutable };
  const scope: Scope = { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable: realpathSync.native(process.execPath) };
  const contents = { 'package.json': Buffer.from(JSON.stringify({ name: '@ysilvestrov/detent', version })),
    'dist/cli.js': Buffer.from('export const inert = true;\n') };
  const contract = makeContract(version, contents);
  const capability: ProtectedCapability = { version, digest: contract.digest,
    reviewers: [{ provider: 'anthropic', id: 'claude', executable: gitExecutable, model: 'claude-haiku-5-5' }] };
  const snapshot = { contract, contents };
  const generationPlan = planProtectedGeneration(dataRoot, contract);
  const published = await withProtectedPackageLock(dataRoot, store => store.publishPlanned(snapshot, generationPlan));
  if (published.status !== 'ok') throw new Error('test protected package lock is busy');
  const generationDirectory = join(dataRoot, 'packages', version, contract.digest, generationPlan.generation);
  const registration = projectRegistrationPath(dataRoot, binding);
  const config = Buffer.from(`# detent:codex-config begin\n[mcp_servers.detent]\n` +
    `command = ${JSON.stringify(scope.nodeExecutable)}\n` +
    `args = [${JSON.stringify(join(generationDirectory, 'dist', 'cli.js'))}, "mcp", "--registration", ${JSON.stringify(registration)}]\n` +
    'env = { NODE_OPTIONS = "", NODE_PATH = "" }\n' + 'enabled_tools = ["cross_review"]\n' + 'tool_timeout_sec = 930\n\n' +
    '[mcp_servers.detent.tools.cross_review]\n' + grant + '# detent:codex-config end\n');
  writeFileSync(join(root, '.gitignore'), '/.codex/config.toml\n');
  mkdirSync(join(root, '.codex'));
  const edits: CheckoutEdit[] = [{ subject: 'codexConfig', path: '.codex/config.toml', beforeHash: null, after: config }];
  const checkout = { generation: generationPlan.generation, steps: [{ subject: 'codexConfig' as const, path: '.codex/config.toml',
    beforeHash: null, afterHash: sha256(config) }],
  ownedBlockHashes: { agents: null, claude: null, configIgnore: null, codexConfig: sha256(config) } };
  await withProjectWriter(dataRoot, binding, writer => {
    const prepared = writer.prepare(writer.read()?.revision ?? null, root, capability, scope, consent, checkout);
    const verify = (target: LocalCheckoutTarget): LocalCheckoutVerification => ({ kind: 'local-file', root: target.root,
      transactionId: target.transactionId, configHash: target.configHash });
    const applied = applyCheckoutJournal(writer, prepared.revision, root, edits, verify);
    return verifyAndActivateCheckoutJournal(writer, applied.revision, root, edits, async target => verify(target));
  });
  return { base, root, dataRoot, binding, scope, capability, config, generationPlan, generationDirectory, registration };
}

const selectedHosts: readonly InstallHost[] = ['codex-cli'];
function doctor(f: Awaited<ReturnType<typeof fixture>>, overrides: Partial<Parameters<typeof doctorLocalPermissions>[0]> = {}) {
  return doctorLocalPermissions({ dataRoot: f.dataRoot, binding: f.binding, root: f.root, selectedHosts,
    checkDelivery: async () => ({ filesInstalled: true, reasons: [] }),
    checkStaticSupport: async input => ({ supported: input.generationDirectory === f.generationDirectory }),
    ...overrides,
  });
}

afterEach(() => { for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe('local permissions doctor', () => {
  test('verifies a fresh local receipt and leaves native and live claims false', async () => {
    const f = await fixture();
    const registrationBefore = readFileSync(f.registration);
    const configBefore = readFileSync(join(f.root, '.codex', 'config.toml'));

    const report = await doctor(f);

    expect(report).toMatchObject({ schemaVersion: 1, filesInstalled: true, runtimeVerified: true,
      setupPolicy: 'local-config-v1', localConfigurationVerified: true, configurationVerified: false,
      nativeProtectionVerified: false, permissionSetupComplete: false, selectedHosts, liveReviewVerified: false });
    expect(report.needsAction).toEqual([]);
    expect(readFileSync(f.registration).equals(registrationBefore)).toBe(true);
    expect(readFileSync(join(f.root, '.codex', 'config.toml')).equals(configBefore)).toBe(true);
  });

  test('reports stale config as needs-action without changing it', async () => {
    const f = await fixture();
    const changed = Buffer.from(f.config.toString().replace('tool_timeout_sec = 930', 'tool_timeout_sec = 931'));
    writeFileSync(join(f.root, '.codex', 'config.toml'), changed);

    const report = await doctor(f);

    expect(report.localConfigurationVerified).toBe(false);
    expect(report.needsAction.join(' ')).toMatch(/config|captured|receipt|differs/i);
    expect(readFileSync(join(f.root, '.codex', 'config.toml')).equals(changed)).toBe(true);
  });

  test('does not verify a revoked registration', async () => {
    const f = await fixture();
    await withProjectWriter(f.dataRoot, f.binding, writer => writer.revoke(writer.read()!.revision));

    const report = await doctor(f);

    expect(report.localConfigurationVerified).toBe(false);
    expect(report.needsAction.join(' ')).toMatch(/disabled|active|revoked/i);
    expect(report.configurationVerified).toBe(false);
    expect(report.liveReviewVerified).toBe(false);
  });

  test('invalidates local verification if registration changes during an awaited check', async () => {
    const f = await fixture();
    const report = await doctor(f, { checkStaticSupport: async input => {
      await withProjectWriter(input.dataRoot, input.binding, writer => writer.revoke(writer.read()!.revision));
      return { supported: true };
    } });

    expect(report.localConfigurationVerified).toBe(false);
    expect(report.runtimeVerified).toBe(false);
    expect(report.needsAction.join(' ')).toMatch(/registration changed/i);
  });
});
