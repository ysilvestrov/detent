import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ProtectedCapability } from '../mcp/registration.js';
import { makeContract, sha256, type RuntimeSnapshot } from '../runtime/contract.js';
import { projectIdFor, type ProjectBinding, type Scope } from '../runtime/project-record.js';
import { planProtectedGeneration } from '../runtime/store.js';
import type { CheckoutEdit, LocalCheckoutTarget, LocalCheckoutVerification } from './checkout-journal.js';
import type { PermissionProposalInput } from './permission-proposal.js';
import {
  runLocalPermissionTransaction,
  type LocalPermissionTransactionDeps,
  type LocalPermissionTransactionInput,
} from './local-permissions.js';

const owned: string[] = [];
afterEach(() => {
  for (const path of owned.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture(dataRootExists = false) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-local-permissions-')));
  owned.push(base);
  const root = join(base, 'checkout');
  const dataRoot = join(base, 'protected');
  const gitCommonDir = join(root, '.git');
  mkdirSync(gitCommonDir, { recursive: true });
  if (dataRootExists) mkdirSync(dataRoot);
  const gitExecutable = join(base, 'git.exe');
  const nodeExecutable = join(base, 'node.exe');
  const reviewerExecutable = join(base, 'reviewer.exe');
  writeFileSync(gitExecutable, 'inert git');
  writeFileSync(nodeExecutable, 'inert node');
  writeFileSync(reviewerExecutable, 'inert reviewer');
  const identity = lstatSync(gitCommonDir, { bigint: true });
  const binding: ProjectBinding = {
    mainRoot: root,
    gitCommonDir,
    gitCommonIdentity: { dev: String(identity.dev), ino: String(identity.ino) },
    gitExecutable,
  };
  const contents = {
    'package.json': Buffer.from(JSON.stringify({ name: '@ysilvestrov/detent', version: '1.2.3' })),
    'dist/cli.js': Buffer.from('export const installed = true;\n'),
  };
  const snapshot: RuntimeSnapshot = { contents, contract: makeContract('1.2.3', contents) };
  const capability: ProtectedCapability = {
    version: snapshot.contract.version,
    digest: snapshot.contract.digest,
    reviewers: [{ provider: 'anthropic', id: 'claude', executable: reviewerExecutable, model: 'claude-haiku-5-5' }],
  };
  const scope: Scope = { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable };
  const generationPlan = planProtectedGeneration(dataRoot, snapshot.contract);
  const registration = join(dataRoot, 'projects', projectIdFor(binding), 'registration.json');
  const entrypoint = join(dataRoot, 'packages', capability.version, capability.digest, generationPlan.generation, 'dist', 'cli.js');
  const configPath = join(root, '.codex', 'config.toml');
  const config = Buffer.from('# detent:codex-config begin\n[mcp_servers.detent]\ncommand = "node"\n# detent:codex-config end\n');
  const edit = (before: Buffer | null): CheckoutEdit => ({
    subject: 'codexConfig', path: '.codex/config.toml', beforeHash: before === null ? null : sha256(before), after: config,
  });
  const proposal = (before: Buffer | null): PermissionProposalInput => ({
    binding,
    root,
    expectedRevision: null,
    capability,
    scope,
    generationPlan,
    pin: { node: nodeExecutable, entrypoint, registration },
    ownedBlockHashes: { agents: null, claude: null, configIgnore: null, codexConfig: sha256(config) },
    edits: [edit(before)],
    observed: [{ path: '.codex/config.toml', sha256: before === null ? null : sha256(before) }],
    options: { targets: ['agents'], hosts: ['codex-cli'], superpowers: null },
  });
  const input: LocalPermissionTransactionInput = { dataRoot, snapshot, proposal: proposal(null) };
  return { base, root, dataRoot, binding, snapshot, capability, generationPlan, registration, entrypoint, configPath, config, proposal, input };
}

function proof(target: LocalCheckoutTarget): LocalCheckoutVerification {
  return { kind: 'local-file', root: target.root, transactionId: target.transactionId, configHash: target.configHash };
}

function dependencies(f: ReturnType<typeof fixture>, overrides: Partial<LocalPermissionTransactionDeps> = {}): LocalPermissionTransactionDeps {
  return {
    authorize: async () => true,
    prepareDataRoot: () => { mkdirSync(f.dataRoot); },
    rebuildUnderProjectLock: async () => ({ status: 'fresh', proposal: f.proposal(null) }),
    verifyLocal: async request => proof(request.target),
    ...overrides,
  };
}

describe('guarded local permission transaction', () => {
  test('rejects a non-Buffer edit payload before presenting consent', async () => {
    const f = fixture();
    const malformed = f.proposal(null);
    (malformed.edits[0] as unknown as { after: unknown }).after = 'not bytes';
    const authorize = vi.fn(async () => true);
    await expect(runLocalPermissionTransaction({ ...f.input, proposal: malformed }, dependencies(f, { authorize })))
      .rejects.toThrow('payload must be a Buffer');
    expect(authorize).not.toHaveBeenCalled();
  });

  test('direct terminal refusal performs no protected-package, registration, or checkout writes', async () => {
    const f = fixture();
    const deps = dependencies(f, {
      authorize: async request => {
        expect(request.bytes).toEqual(expect.any(Buffer));
        expect(request.sha256).toMatch(/^[a-f0-9]{64}$/);
        return false;
      },
      prepareDataRoot: vi.fn(),
      rebuildUnderProjectLock: vi.fn(),
      verifyLocal: vi.fn(),
    });

    await expect(runLocalPermissionTransaction(f.input, deps)).resolves.toMatchObject({ status: 'refused' });
    expect(deps.prepareDataRoot).not.toHaveBeenCalled();
    expect(deps.rebuildUnderProjectLock).not.toHaveBeenCalled();
    expect(deps.verifyLocal).not.toHaveBeenCalled();
    expect(existsSync(f.dataRoot)).toBe(false);
    expect(readdirSync(f.root)).toEqual(['.git']);
  });

  test('publishes the approved generation before the project lock and activates the exact journal edits', async () => {
    const f = fixture();
    const events: string[] = [];
    const deps = dependencies(f, {
      authorize: async request => {
        events.push('authorize');
        request.bytes.fill(0); // The presenter receives a copy, not mutable transaction authority.
        return true;
      },
      prepareDataRoot: () => { events.push('prepare-root'); mkdirSync(f.dataRoot); },
      rebuildUnderProjectLock: async context => {
        events.push('recheck');
        expect(context.record).toBeNull();
        expect(context.published.generation).toBe(f.generationPlan.generation);
        expect(context.published.directory).toBe(dirname(dirname(f.entrypoint)));
        expect(readFileSync(f.entrypoint, 'utf8')).toContain('installed = true');
        return { status: 'fresh', proposal: f.proposal(null) };
      },
      verifyLocal: async request => {
        events.push(`verify:${request.target.phase}`);
        expect(request.generationDirectory).toBe(dirname(dirname(f.entrypoint)));
        if (request.target.phase === 'before-config') expect(existsSync(f.configPath)).toBe(false);
        else expect(readFileSync(f.configPath)).toEqual(f.config);
        return proof(request.target);
      },
    });

    const result = await runLocalPermissionTransaction(f.input, deps);

    expect(result.status).toBe('active');
    if (result.status !== 'active') throw new Error(`unexpected ${result.status}`);
    expect(result.package).toEqual({ generation: f.generationPlan.generation, reused: false });
    expect(result.record.worktrees).toEqual([expect.objectContaining({ root: f.root, state: 'active' })]);
    expect(result.record.checkoutReceipts).toEqual([expect.objectContaining({ root: f.root, verificationKind: 'local-file' })]);
    expect(result.record.checkoutIntent).toBeNull();
    expect(readFileSync(f.configPath)).toEqual(f.config);
    expect(readFileSync(f.registration, 'utf8')).toContain('"state":"active"');
    expect(events).toEqual(['authorize', 'prepare-root', 'recheck', 'verify:before-config', 'verify:after-config']);
  });

  test('an approved stale checkout publishes the package but makes no registration or checkout write', async () => {
    const f = fixture();
    const foreign = Buffer.from('# external config appeared after consent\n');
    const deps = dependencies(f, {
      authorize: async () => {
        mkdirSync(dirname(f.configPath));
        writeFileSync(f.configPath, foreign);
        return true;
      },
      rebuildUnderProjectLock: async () => ({ status: 'fresh', proposal: f.proposal(foreign) }),
    });

    const result = await runLocalPermissionTransaction(f.input, deps);

    expect(result).toMatchObject({
      status: 'stale',
      package: { generation: f.generationPlan.generation, reused: false },
    });
    expect(readFileSync(f.configPath)).toEqual(foreign);
    expect(existsSync(f.registration)).toBe(false);
    expect(existsSync(f.entrypoint)).toBe(true);
  });
});
