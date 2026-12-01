import { afterEach, describe, expect, test } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { LocalCheckoutTarget, LocalCheckoutVerification } from '../install/checkout-journal.js';
import { applyCheckoutJournal, verifyAndActivateCheckoutJournal, type CheckoutEdit } from '../install/checkout-journal.js';
import { projectRegistrationPath, withProjectWriter } from '../runtime/project-writer.js';
import { type ProjectBinding, type Scope } from '../runtime/project-record.js';
import { sha256 } from '../runtime/contract.js';
import type { ProtectedCapability } from '../mcp/registration.js';
import { revokeLocalPermissions } from './permissions.js';

const fixtures: string[] = [];
const version = '1.2.3';
const digest = 'a'.repeat(64);
const generation = '00000000-0000-4000-8000-000000000001';
const grant = 'approval_mode = "approve"\n';
const consent = { source: 'interactive-user', operatorAssumption: ':workspace' } as const;

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-permissions-')));
  fixtures.push(base);
  const mainRoot = join(base, 'main');
  const linkedRoot = join(base, 'linked');
  const dataRoot = join(base, 'data');
  mkdirSync(mainRoot); mkdirSync(linkedRoot); mkdirSync(dataRoot); mkdirSync(join(mainRoot, '.git'));
  const gitExecutable = join(base, 'git-fixture'); writeFileSync(gitExecutable, 'inert');
  const reviewer = join(base, 'reviewer-fixture'); writeFileSync(reviewer, 'inert');
  const gitCommonDir = join(mainRoot, '.git');
  const { dev, ino } = lstatSync(gitCommonDir, { bigint: true });
  const binding: ProjectBinding = { mainRoot, gitCommonDir, gitCommonIdentity: { dev: String(dev), ino: String(ino) }, gitExecutable };
  const capability: ProtectedCapability = { version, digest,
    reviewers: [{ provider: 'anthropic', id: 'claude', executable: reviewer, model: 'claude-haiku-5-5' }] };
  const scope: Scope = { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable: realpathSync.native(process.execPath) };
  return { base, mainRoot, linkedRoot, dataRoot, binding, capability, scope };
}

function configFor(f: ReturnType<typeof fixture>, configGeneration = generation): Buffer {
  const root = join(f.dataRoot, 'packages', version, digest, configGeneration);
  const pin = { node: f.scope.nodeExecutable, entrypoint: join(root, 'dist', 'cli.js'), registration: projectRegistrationPath(f.dataRoot, f.binding) };
  return Buffer.from(`# detent:codex-config begin\n[mcp_servers.detent]\n` +
    `command = ${JSON.stringify(pin.node)}\n` +
    `args = [${JSON.stringify(pin.entrypoint)}, "mcp", "--registration", ${JSON.stringify(pin.registration)}]\n` +
    'env = { NODE_OPTIONS = "", NODE_PATH = "" }\n' + 'enabled_tools = ["cross_review"]\n' + 'tool_timeout_sec = 930\n\n' +
    '[mcp_servers.detent.tools.cross_review]\n' + grant + '# detent:codex-config end\n');
}

async function installCheckout(f: ReturnType<typeof fixture>, root: string, config: Buffer) {
  const path = '.codex/config.toml';
  const edits: CheckoutEdit[] = [{ subject: 'codexConfig', path, beforeHash: null, after: config }];
  const checkout = { generation, steps: [{ subject: 'codexConfig' as const, path, beforeHash: null, afterHash: sha256(config) }],
  ownedBlockHashes: { agents: null, claude: null, configIgnore: null, codexConfig: sha256(config) } };
  await withProjectWriter(f.dataRoot, f.binding, writer => {
    const prepared = writer.prepare(writer.read()?.revision ?? null, root, f.capability, f.scope, consent, checkout);
    const verify = (target: LocalCheckoutTarget): LocalCheckoutVerification => ({ kind: 'local-file', root: target.root,
      transactionId: target.transactionId, configHash: target.configHash });
    const applied = applyCheckoutJournal(writer, prepared.revision, root, edits, verify);
    return verifyAndActivateCheckoutJournal(writer, applied.revision, root, edits, async target => verify(target));
  });
}

async function beginInterruptedCheckout(f: ReturnType<typeof fixture>, before: Buffer, after: Buffer) {
  const nextGeneration = '00000000-0000-4000-8000-000000000002';
  const checkout = { generation: nextGeneration, steps: [{ subject: 'codexConfig' as const, path: '.codex/config.toml',
    beforeHash: sha256(before), afterHash: sha256(after) }],
  ownedBlockHashes: { agents: null, claude: null, configIgnore: null, codexConfig: sha256(after) } };
  const result = await withProjectWriter(f.dataRoot, f.binding, writer => {
    const active = writer.read();
    if (!active) throw new Error('test checkout was not registered');
    const pending = writer.prepare(active.revision, f.mainRoot, f.capability, f.scope, undefined, checkout);
    return writer.revoke(pending.revision);
  });
  if (result.status !== 'ok') throw new Error('test project writer is busy');
}

afterEach(() => { for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe('permissions revoke', () => {
  test('disables admission before removing only the owned approval and is idempotent', async () => {
    const f = fixture();
    const config = configFor(f);
    const path = join(f.mainRoot, '.codex', 'config.toml');
    await installCheckout(f, f.mainRoot, config);

    const result = await revokeLocalPermissions({ dataRoot: f.dataRoot, binding: f.binding });

    expect(result.status).toBe('revoked');
    expect(result.cleanup).toEqual([{ root: f.mainRoot, status: 'cleaned' }]);
    const after = readFileSync(path, 'utf8');
    expect(after).toContain('[mcp_servers.detent]\n');
    expect(after).not.toContain(grant);
    expect(existsSync(path)).toBe(true);
    const again = await revokeLocalPermissions({ dataRoot: f.dataRoot, binding: f.binding });
    expect(again.status).toBe('revoked');
    expect(again.cleanup).toEqual([{ root: f.mainRoot, status: 'cleaned' }]);
    expect(readFileSync(path, 'utf8')).toBe(after);
  });

  test('keeps offline sibling pending while cleaning the available checkout', async () => {
    const f = fixture();
    const config = configFor(f);
    await installCheckout(f, f.mainRoot, config);
    await installCheckout(f, f.linkedRoot, config);
    rmSync(f.linkedRoot, { recursive: true });

    const result = await revokeLocalPermissions({ dataRoot: f.dataRoot, binding: f.binding });

    expect(result.status).toBe('needs-action');
    expect(result.cleanup).toEqual([
      { root: f.mainRoot, status: 'cleaned' },
      expect.objectContaining({ root: f.linkedRoot, status: 'pending' }),
    ]);
  });

  test('cleans an already absent config after checking its checkout path', async () => {
    const f = fixture();
    await installCheckout(f, f.mainRoot, configFor(f));
    rmSync(join(f.mainRoot, '.codex', 'config.toml'));

    const result = await revokeLocalPermissions({ dataRoot: f.dataRoot, binding: f.binding });

    expect(result.status).toBe('revoked');
    expect(result.cleanup).toEqual([{ root: f.mainRoot, status: 'cleaned' }]);
  });

  test('revokes an interrupted archive after the approved image was written', async () => {
    const f = fixture();
    const before = configFor(f);
    const after = configFor(f, '00000000-0000-4000-8000-000000000002');
    await installCheckout(f, f.mainRoot, before);
    await beginInterruptedCheckout(f, before, after);
    // Simulate process stop after publishing the config, before its checkpoint.
    writeFileSync(join(f.mainRoot, '.codex', 'config.toml'), after);

    const result = await revokeLocalPermissions({ dataRoot: f.dataRoot, binding: f.binding });

    expect(result.status).toBe('revoked');
    expect(readFileSync(join(f.mainRoot, '.codex', 'config.toml'), 'utf8')).not.toContain(grant);
  });

  test('retries safely when archive config is already cleaned before cleanup checkpoint', async () => {
    const f = fixture();
    const before = configFor(f);
    const after = configFor(f, '00000000-0000-4000-8000-000000000002');
    await installCheckout(f, f.mainRoot, before);
    await beginInterruptedCheckout(f, before, after);
    const cleanedImage = Buffer.from(after.toString().replace(grant, ''));
    writeFileSync(join(f.mainRoot, '.codex', 'config.toml'), cleanedImage);

    const result = await revokeLocalPermissions({ dataRoot: f.dataRoot, binding: f.binding });

    expect(result.status).toBe('revoked');
    expect(readFileSync(join(f.mainRoot, '.codex', 'config.toml')).equals(cleanedImage)).toBe(true);
  });

  test('uses the verified prior receipt for an interrupted before-config image', async () => {
    const f = fixture();
    const before = configFor(f);
    const after = configFor(f, '00000000-0000-4000-8000-000000000002');
    await installCheckout(f, f.mainRoot, before);
    await beginInterruptedCheckout(f, before, after);

    const result = await revokeLocalPermissions({ dataRoot: f.dataRoot, binding: f.binding });

    expect(result.status).toBe('revoked');
    expect(readFileSync(join(f.mainRoot, '.codex', 'config.toml'), 'utf8')).not.toContain(grant);
  });

  test('retries an already removed prior approval before the cleanup checkpoint', async () => {
    const f = fixture();
    const before = configFor(f);
    const after = configFor(f, '00000000-0000-4000-8000-000000000002');
    await installCheckout(f, f.mainRoot, before);
    await beginInterruptedCheckout(f, before, after);
    const cleanedImage = Buffer.from(before.toString().replace(grant, ''));
    writeFileSync(join(f.mainRoot, '.codex', 'config.toml'), cleanedImage);

    const result = await revokeLocalPermissions({ dataRoot: f.dataRoot, binding: f.binding });

    expect(result.status).toBe('revoked');
    expect(readFileSync(join(f.mainRoot, '.codex', 'config.toml')).equals(cleanedImage)).toBe(true);
  });

  test('refuses changed ownership and leaves that checkout pending after disabling', async () => {
    const f = fixture();
    const config = configFor(f);
    await installCheckout(f, f.mainRoot, config);
    const path = join(f.mainRoot, '.codex', 'config.toml');
    writeFileSync(path, Buffer.from(config.toString().replace('tool_timeout_sec = 930', 'tool_timeout_sec = 931')));

    const result = await revokeLocalPermissions({ dataRoot: f.dataRoot, binding: f.binding });

    expect(result.status).toBe('needs-action');
    expect(result.cleanup[0]).toMatchObject({ root: f.mainRoot, status: 'pending' });
    expect(readFileSync(path, 'utf8')).toContain(grant);
    const cleanup = result.cleanup[0];
    expect(cleanup?.status).toBe('pending');
    if (cleanup?.status === 'pending') expect(cleanup.reason).toMatch(/ownership|receipt|differs/i);
  });
});
