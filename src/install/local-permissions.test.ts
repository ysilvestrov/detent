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
  recoverPendingLocalPermissionTransaction,
  runLocalPermissionTransaction,
  type LocalPermissionVerificationRequest,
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
    verifyLocal: async (request: LocalPermissionVerificationRequest) => proof(request.target),
    ...overrides,
  };
}

function interruptedInput(f: ReturnType<typeof fixture>): LocalPermissionTransactionInput {
  const proposal = f.proposal(null);
  const manifest = Buffer.from('{"kept":true}\n');
  mkdirSync(join(f.root, '.detent'), { recursive: true });
  writeFileSync(join(f.root, '.detent', 'manifest.json'), manifest);
  const delivery = Buffer.from('# managed delivery\n');
  proposal.edits = [
    { subject: 'block', path: 'AGENTS.md', beforeHash: null, after: delivery },
    ...proposal.edits,
  ];
  proposal.ownedBlockHashes.agents = sha256(delivery);
  proposal.observed = [
    ...proposal.observed,
    { path: '.detent/manifest.json', sha256: sha256(manifest) },
    { path: 'AGENTS.md', sha256: null },
  ];
  return { ...f.input, proposal };
}

function recoveryPlan(f: ReturnType<typeof fixture>, revision: number, config: Buffer | null): PermissionProposalInput {
  const proposal = f.proposal(config);
  proposal.expectedRevision = revision;
  proposal.generationPlan = { kind: 'reuse', previousGeneration: f.generationPlan.generation, generation: f.generationPlan.generation };
  proposal.ownedBlockHashes.agents = sha256(Buffer.from('# managed delivery\n'));
  proposal.observed = [
    { path: '.codex/config.toml', sha256: config === null ? null : sha256(config) },
    { path: '.detent/manifest.json', sha256: sha256(readFileSync(join(f.root, '.detent', 'manifest.json'))) },
    { path: 'AGENTS.md', sha256: sha256(Buffer.from('# managed delivery\n')) },
  ];
  return proposal;
}

function recoveryDependencies(f: ReturnType<typeof fixture>) {
  return {
    rebuildUnderProjectLock: async ({ record }: { record: import('../runtime/project-record.js').ProtectedRecord }) => {
      const deliveryPath = join(f.root, 'AGENTS.md');
      const delivery = existsSync(deliveryPath) ? readFileSync(deliveryPath) : null;
      const config = existsSync(f.configPath) ? readFileSync(f.configPath) : null;
      const manifest = readFileSync(join(f.root, '.detent', 'manifest.json'));
      const proposal = recoveryPlan(f, record.revision, config);
      if (delivery !== null) proposal.observed.find(item => item.path === 'AGENTS.md')!.sha256 = sha256(delivery);
      proposal.observed.find(item => item.path === '.detent/manifest.json')!.sha256 = sha256(manifest);
      const observed = [
        { path: '.codex/config.toml', bytes: config },
        { path: '.detent/manifest.json', bytes: manifest },
        { path: 'AGENTS.md', bytes: delivery },
      ];
      return { status: 'fresh' as const, proposal, observed };
    },
    verifyLocal: async (request: LocalPermissionVerificationRequest) => proof(request.target),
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

    expect(result.status, result.status === 'needs-action' ? result.reason : 'expected active recovery').toBe('active');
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

  test('revalidates an unchanged active checkout without consent or checkout writes', async () => {
    const f = fixture();
    const first = await runLocalPermissionTransaction(f.input, dependencies(f));
    expect(first.status).toBe('active');
    if (first.status !== 'active') return;
    const receipt = first.record.checkoutReceipts.find(item => item.root === f.root)!;
    const generationPlan = { kind: 'reuse' as const, previousGeneration: f.generationPlan.generation, generation: f.generationPlan.generation };
    const proposal: PermissionProposalInput = {
      ...f.proposal(f.config), expectedRevision: first.record.revision, generationPlan,
    };
    const activeInput = { ...f.input, proposal };
    const registrationBefore = readFileSync(f.registration);
    const configBefore = readFileSync(f.configPath);
    const authorize = vi.fn(async () => { throw new Error('active reuse must not ask for consent'); });
    const verifyLocal = vi.fn(async request => {
      expect(request.target).toEqual({ phase: 'after-config', root: f.root, transactionId: receipt.transactionId,
        configHash: sha256(configBefore) });
      return proof(request.target);
    });
    const result = await runLocalPermissionTransaction(activeInput, dependencies(f, {
      prepareDataRoot: () => undefined,
      authorize,
      rebuildUnderProjectLock: async () => ({ status: 'fresh', decision: 'reuse', proposal }),
      verifyLocal,
    }), 'reuse');
    expect(result.status, result.status === 'needs-action' ? result.reason : 'expected active recovery').toBe('active');
    expect(authorize).not.toHaveBeenCalled();
    expect(verifyLocal).toHaveBeenCalledTimes(1);
    expect(readFileSync(f.registration)).toEqual(registrationBefore);
    expect(readFileSync(f.configPath)).toEqual(configBefore);
  });

  test('allows a verified current scope to attach a linked checkout without a new grant', async () => {
    const f = fixture();
    const first = await runLocalPermissionTransaction(f.input, dependencies(f));
    expect(first.status).toBe('active');
    if (first.status !== 'active') return;
    const linkedRoot = join(f.base, 'linked');
    mkdirSync(join(linkedRoot, '.git'), { recursive: true });
    const generationPlan = { kind: 'reuse' as const, previousGeneration: f.generationPlan.generation, generation: f.generationPlan.generation };
    const proposal: PermissionProposalInput = {
      ...f.proposal(null), root: linkedRoot, expectedRevision: first.record.revision, generationPlan,
    };
    const authorize = vi.fn(async () => { throw new Error('linked reuse must not ask for a new grant'); });
    const result = await runLocalPermissionTransaction({ ...f.input, proposal }, dependencies(f, {
      prepareDataRoot: () => undefined,
      authorize,
      rebuildUnderProjectLock: async () => ({ status: 'fresh', decision: 'reuse', proposal }),
    }), 'reuse');
    expect(result.status, result.status === 'needs-action' ? result.reason : 'expected active recovery').toBe('active');
    if (result.status !== 'active') return;
    expect(authorize).not.toHaveBeenCalled();
    expect(result.package).toEqual({ generation: f.generationPlan.generation, reused: true });
    expect(result.record.scopes).toHaveLength(1);
    expect(result.record.checkoutReceipts.find(item => item.root === linkedRoot)?.approval).toBeNull();
    expect(readFileSync(join(linkedRoot, '.codex', 'config.toml'))).toEqual(f.config);
  });

  test('rejects proposal drift found after active local verification', async () => {
    const f = fixture();
    const first = await runLocalPermissionTransaction(f.input, dependencies(f));
    expect(first.status).toBe('active');
    if (first.status !== 'active') return;
    const generationPlan = { kind: 'reuse' as const, previousGeneration: f.generationPlan.generation, generation: f.generationPlan.generation };
    const proposal: PermissionProposalInput = { ...f.proposal(f.config), expectedRevision: first.record.revision, generationPlan };
    const registrationBefore = readFileSync(f.registration);
    let rechecks = 0;
    const verifyLocal = vi.fn(async request => proof(request.target));
    const result = await runLocalPermissionTransaction({ ...f.input, proposal }, dependencies(f, {
      prepareDataRoot: () => undefined,
      authorize: vi.fn(async () => true),
      rebuildUnderProjectLock: async () => {
        rechecks++;
        return rechecks === 1 ? { status: 'fresh', decision: 'reuse', proposal }
          : { status: 'stale', reason: 'observed checkout bytes changed after verification' };
      },
      verifyLocal,
    }), 'reuse');
    expect(verifyLocal).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'stale', reason: 'observed checkout bytes changed after verification' });
    expect(rechecks).toBe(2);
    expect(readFileSync(f.registration)).toEqual(registrationBefore);
  });

  test('refuses reuse when the locked planner does not confirm the disposition', async () => {
    const f = fixture();
    const first = await runLocalPermissionTransaction(f.input, dependencies(f));
    expect(first.status).toBe('active');
    if (first.status !== 'active') return;
    const generationPlan = { kind: 'reuse' as const, previousGeneration: f.generationPlan.generation, generation: f.generationPlan.generation };
    const proposal: PermissionProposalInput = { ...f.proposal(f.config), expectedRevision: first.record.revision, generationPlan };
    const authorize = vi.fn(async () => true);
    const result = await runLocalPermissionTransaction({ ...f.input, proposal }, dependencies(f, {
      prepareDataRoot: () => undefined,
      authorize,
      rebuildUnderProjectLock: async () => ({ status: 'fresh', proposal }),
    }), 'reuse');
    expect(result.status).toBe('stale');
    expect(authorize).not.toHaveBeenCalled();
  });

  test('recovers the exact pending intent after a delivery step and failed pre-config verification', async () => {
    const f = fixture();
    const start = interruptedInput(f);
    let firstVerification = true;
    const initial = await runLocalPermissionTransaction(start, dependencies(f, {
      rebuildUnderProjectLock: async () => ({ status: 'fresh', proposal: start.proposal }),
      verifyLocal: async request => {
        if (firstVerification) {
          firstVerification = false;
          throw new Error('simulated pre-config verifier interruption');
        }
        return proof(request.target);
      },
    }));
    expect(initial.status, initial.status === 'stale' ? initial.reason : 'expected pending recovery fixture').toBe('pending');
    if (initial.status !== 'pending') return;
    expect(initial.record.checkoutIntent?.completed).toBe(1);
    expect(readFileSync(join(f.root, 'AGENTS.md'))).toEqual(Buffer.from('# managed delivery\n'));
    expect(existsSync(f.configPath)).toBe(false);

    const proposal = recoveryPlan(f, initial.record.revision, null);
    const result = await recoverPendingLocalPermissionTransaction({ dataRoot: f.dataRoot, proposal,
      observed: [
        { path: '.codex/config.toml', bytes: null },
        { path: '.detent/manifest.json', bytes: Buffer.from('{"kept":true}\n') },
        { path: 'AGENTS.md', bytes: Buffer.from('# managed delivery\n') },
      ] }, recoveryDependencies(f));
    expect(result.status, result.status === 'needs-action' ? result.reason : 'expected active recovery').toBe('active');
    if (result.status !== 'active') return;
    expect(result.record.checkoutIntent).toBeNull();
    expect(result.record.checkoutReceipts.find(item => item.root === f.root)?.verificationKind).toBe('local-file');
    expect(readFileSync(f.configPath)).toEqual(f.config);
  });

  test('recovers a config after-image written before its journal checkpoint', async () => {
    const f = fixture();
    const start = interruptedInput(f);
    const initial = await runLocalPermissionTransaction(start, dependencies(f, {
      rebuildUnderProjectLock: async () => ({ status: 'fresh', proposal: start.proposal }),
      verifyLocal: async () => { throw new Error('interrupt before config write'); },
    }));
    expect(initial.status, initial.status === 'stale' ? initial.reason : 'expected pending recovery fixture').toBe('pending');
    if (initial.status !== 'pending') return;
    expect(initial.record.checkoutIntent?.completed).toBe(1);

    mkdirSync(dirname(f.configPath), { recursive: true });
    writeFileSync(f.configPath, f.config);
    const configBeforeRecovery = readFileSync(f.configPath);
    const proposal = recoveryPlan(f, initial.record.revision, configBeforeRecovery);
    const result = await recoverPendingLocalPermissionTransaction({ dataRoot: f.dataRoot, proposal,
      observed: [
        { path: '.codex/config.toml', bytes: configBeforeRecovery },
        { path: '.detent/manifest.json', bytes: Buffer.from('{"kept":true}\n') },
        { path: 'AGENTS.md', bytes: Buffer.from('# managed delivery\n') },
      ] }, recoveryDependencies(f));
    expect(result.status, result.status === 'needs-action' ? result.reason : 'expected active recovery').toBe('active');
    if (result.status !== 'active') return;
    expect(readFileSync(f.configPath)).toEqual(configBeforeRecovery);
    expect(result.record.checkoutIntent).toBeNull();
  });

  test('leaves the intent pending when an unchanged observed dependency drifts during verification', async () => {
    const f = fixture();
    const start = interruptedInput(f);
    const initial = await runLocalPermissionTransaction(start, dependencies(f, {
      rebuildUnderProjectLock: async () => ({ status: 'fresh', proposal: start.proposal }),
      verifyLocal: async () => { throw new Error('interrupt before config write'); },
    }));
    expect(initial.status).toBe('pending');
    if (initial.status !== 'pending') return;
    const proposal = recoveryPlan(f, initial.record.revision, null);
    const result = await recoverPendingLocalPermissionTransaction({ dataRoot: f.dataRoot, proposal,
      observed: [
        { path: '.codex/config.toml', bytes: null },
        { path: '.detent/manifest.json', bytes: Buffer.from('{"kept":true}\n') },
        { path: 'AGENTS.md', bytes: Buffer.from('# managed delivery\n') },
      ] }, {
      ...recoveryDependencies(f),
      verifyLocal: async request => {
        writeFileSync(join(f.root, '.detent', 'manifest.json'), '{"changed":true}\n');
        return proof(request.target);
      },
    });
    expect(result.status).toBe('pending');
    if (result.status !== 'pending') return;
    expect(result.record.checkoutIntent).not.toBeNull();
    expect(result.configMayHaveChanged).toBe(false);
    expect(existsSync(f.configPath)).toBe(false);
  });

  test('does not activate if an unchanged observation drifts during final verification', async () => {
    const f = fixture();
    const start = interruptedInput(f);
    const initial = await runLocalPermissionTransaction(start, dependencies(f, {
      rebuildUnderProjectLock: async () => ({ status: 'fresh', proposal: start.proposal }),
      verifyLocal: async () => { throw new Error('interrupt before config write'); },
    }));
    expect(initial.status).toBe('pending');
    if (initial.status !== 'pending') return;
    const proposal = recoveryPlan(f, initial.record.revision, null);
    const result = await recoverPendingLocalPermissionTransaction({ dataRoot: f.dataRoot, proposal,
      observed: [
        { path: '.codex/config.toml', bytes: null },
        { path: '.detent/manifest.json', bytes: Buffer.from('{"kept":true}\n') },
        { path: 'AGENTS.md', bytes: Buffer.from('# managed delivery\n') },
      ] }, {
      ...recoveryDependencies(f),
      verifyLocal: async request => {
        if (request.target.phase === 'after-config') {
          writeFileSync(join(f.root, '.detent', 'manifest.json'), '{"changed":true}\n');
        }
        return proof(request.target);
      },
    });
    expect(result.status).toBe('pending');
    if (result.status !== 'pending') return;
    expect(result.record.checkoutIntent?.completed).toBe(result.record.checkoutIntent?.steps.length);
    expect(result.record.checkoutIntent).not.toBeNull();
    expect(result.configMayHaveChanged).toBe(true);
  });
});
