import { afterEach, describe, expect, test, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { applyCheckoutJournal, verifyAndActivateCheckoutJournal, type CheckoutEdit, type LocalCheckoutTarget, type LocalCheckoutVerification } from '../install/checkout-journal.js';
import type { ClaudeReviewResult } from '../mcp/claude.js';
import { gitEnvironment, readAdmission, type ProtectedCapability } from '../mcp/registration.js';
import type { PreparedReview } from '../mcp/input.js';
import { serveMcp } from '../mcp/server.js';
import { sha256 } from './contract.js';
import { checkoutTransactionId, parseProtectedRecord, projectIdFor, scopeHashFor, type CheckoutIntentInput, type ConsentReceipt, type ProjectBinding, type ProtectedRecord, type Scope } from './project-record.js';
import { projectRegistrationPath, withProjectWriter, type ProjectWriter } from './project-writer.js';

// Faults wrap real I/O; the writer has no testing hooks and all writes stay in owned fixtures.
const faults = vi.hoisted(() => ({
  afterTemporary: undefined as undefined | ((path: string) => void),
  afterRegistrationRead: undefined as undefined | { path: string; action: () => void },
  afterStagedRead: undefined as undefined | { path: string; remaining: number; action: () => void },
  failRename: false,
}));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const stages = new Map<number, string>();
  return { ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      const bytes = fs.readFileSync(...args);
      if (String(args[0]) === faults.afterRegistrationRead?.path) {
        const action = faults.afterRegistrationRead.action;
        faults.afterRegistrationRead = undefined;
        action();
      }
      if (String(args[0]) === faults.afterStagedRead?.path && --faults.afterStagedRead.remaining === 0) {
        const action = faults.afterStagedRead.action;
        faults.afterStagedRead = undefined;
        action();
      }
      return bytes;
    },
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      const path = String(args[0]);
      if (/registration\.[^.]+\.tmp$/.test(path)) stages.set(fd, path);
      return fd;
    },
    closeSync: (fd: number) => {
      fs.closeSync(fd);
      const path = stages.get(fd);
      stages.delete(fd);
      if (path && faults.afterTemporary) {
        const action = faults.afterTemporary;
        faults.afterTemporary = undefined;
        action(path);
      }
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      if (faults.failRename && /registration\.[^.]+\.tmp$/.test(String(args[0]))) throw new Error('fixture rename failure');
      fs.renameSync(...args);
    },
  };
});
afterEach(() => { faults.afterTemporary = undefined; faults.afterRegistrationRead = undefined; faults.afterStagedRead = undefined; faults.failRename = false; });

const pin = { version: '1.2.3', digest: 'a'.repeat(64) };
const interactiveConsent = { source: 'interactive-user', operatorAssumption: ':workspace' } as const;
const nativeConsent = { source: 'native-host-approval', operatorAssumption: ':workspace' } as const;
function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-project-writer-')));
  const mainRoot = join(base, 'main');
  const linked = join(base, 'linked');
  const dataRoot = join(base, 'data');
  mkdirSync(mainRoot); mkdirSync(linked); mkdirSync(dataRoot); mkdirSync(join(mainRoot, '.git'));
  const gitExecutable = join(base, 'owned-inert-git.exe');
  const reviewer = join(base, 'owned-inert-reviewer.exe');
  writeFileSync(gitExecutable, 'owned inert executable fixture; never executed');
  writeFileSync(reviewer, 'owned inert reviewer fixture; never executed');
  const gitCommonDir = join(mainRoot, '.git');
  const { dev, ino } = lstatSync(gitCommonDir, { bigint: true });
  const binding: ProjectBinding = { mainRoot, gitCommonDir, gitCommonIdentity: { dev: String(dev), ino: String(ino) }, gitExecutable };
  const capability = { ...pin, reviewers: [{ provider: 'anthropic' as const, id: 'claude' as const, executable: reviewer, model: 'claude-haiku-5-5' as const }] };
  const scope: Scope = { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable: realpathSync.native(process.execPath) };
  return { base, mainRoot, linked, dataRoot, binding, capability, scope, path: projectRegistrationPath(dataRoot, binding) };
}
type Fixture = ReturnType<typeof fixture>;
async function transact(f: Fixture, action: (writer: ProjectWriter) => unknown | Promise<unknown>) {
  const result = await withProjectWriter(f.dataRoot, f.binding, action);
  expect(result.status).toBe('ok');
}
function checkout(root: string): { input: CheckoutIntentInput; edits: CheckoutEdit[] } {
  const path = '.codex/config.toml';
  const file = join(root, path);
  const beforeHash = existsSync(file) ? sha256(readFileSync(file)) : null;
  const after = Buffer.from('# inert fixture config only\n');
  return {
    input: {
      generation: '00000000-0000-4000-8000-000000000001',
      steps: [{ subject: 'codexConfig', path, beforeHash, afterHash: sha256(after) }],
      ownedBlockHashes: { agents: null, claude: null, configIgnore: null, codexConfig: sha256(after) },
    },
    edits: [{ subject: 'codexConfig', path, beforeHash, after }],
  };
}
function localVerification(target: LocalCheckoutTarget): LocalCheckoutVerification {
  return { kind: 'local-file', root: target.root, transactionId: target.transactionId, configHash: target.configHash };
}
function complete(w: ProjectWriter, expected: number, root: string, edits: readonly CheckoutEdit[]) {
  const applied = applyCheckoutJournal(w, expected, root, edits, target => localVerification(target));
  return verifyAndActivateCheckoutJournal(w, applied.revision, root, edits, async target => localVerification(target));
}
function install(w: ProjectWriter, expected: number | null, root: string, capability: ProtectedCapability, scope: Scope, consent?: ConsentReceipt) {
  const { input, edits } = checkout(root);
  const pending = w.prepare(expected, root, capability, scope, consent, input);
  return complete(w, pending.revision, root, edits);
}
async function active(f: Fixture) {
  await transact(f, w => install(w, null, f.mainRoot, f.capability, f.scope, interactiveConsent));
}

function storedLegacy(f: Fixture) {
  const legacyScope: Scope = { ...f.scope, setupPolicy: 'standard-contract-v2' };
  const scopeHash = scopeHashFor(f.binding, f.capability, legacyScope);
  const { input } = checkout(f.mainRoot);
  const projectId = projectIdFor(f.binding);
  const pending = {
    root: f.mainRoot, pin: { ...pin, generation: input.generation, nodeExecutable: legacyScope.nodeExecutable },
    scopeHash, startedRevision: 1, revokedAt: null, previousPin: null, previousReceiptHash: null,
    steps: input.steps, ownedBlockHashes: input.ownedBlockHashes, approval: interactiveConsent,
  };
  const intent = { ...pending, id: checkoutTransactionId(projectId, pending), completed: 1 };
  const record: ProtectedRecord = {
    ...f.binding, schemaVersion: 2, projectId, revision: 2, enabled: true, capabilities: [f.capability],
    scopes: [{ ...pin, ...legacyScope, scopeHash, ...interactiveConsent }],
    worktrees: [{ root: f.mainRoot, configPath: join(f.mainRoot, '.codex', 'config.toml'), ...pin, state: 'pending' }],
    cleanupPending: [], revokedAt: null, checkoutReceipts: [], checkoutIntent: intent, checkoutCleanup: [],
  };
  mkdirSync(join(f.dataRoot, 'projects'));
  mkdirSync(dirname(f.path));
  return { record, intent };
}

describe('project writer transitions', () => {
  test('refuses to publish a new retired scope even with a fresh receipt', async () => {
    const f = fixture();
    const retired: Scope = { ...f.scope, setupPolicy: 'standard-contract-v2' };
    const { input } = checkout(f.mainRoot);
    await expect(withProjectWriter(f.dataRoot, f.binding,
      w => w.prepare(null, f.mainRoot, f.capability, retired, interactiveConsent, input))).rejects.toThrow(/setup policy/i);
    expect(existsSync(dirname(f.path))).toBe(false);
  });

  test('refuses direct activation of a completed retired intent', async () => {
    const f = fixture();
    const { record, intent } = storedLegacy(f);
    const before = Buffer.from(JSON.stringify(record));
    writeFileSync(f.path, before);
    await expect(withProjectWriter(f.dataRoot, f.binding, w => w.activate(2, f.mainRoot, {
      kind: 'local-file',
      transactionId: intent.id,
      assertCheckoutCurrent: () => { throw new Error('retired intent reached publication'); },
    }))).rejects.toThrow(/setup policy/i);
    expect(readFileSync(f.path)).toEqual(before);
  });

  test('retains retired ownership through cleanup and admits only a freshly approved current scope', async () => {
    const f = fixture();
    const gitExecutable = realpathSync.native(resolve(execFileSync('git', ['--exec-path'], {
      encoding: 'utf8', windowsHide: true, env: gitEnvironment(),
    }).trim(), process.platform === 'win32' ? 'git.exe' : 'git'));
    execFileSync(gitExecutable, ['init', '-q', '-b', 'main'], { cwd: f.mainRoot, windowsHide: true, env: gitEnvironment() });
    f.binding = { ...f.binding, gitExecutable };
    const { record, intent } = storedLegacy(f);
    const oldReceipt = {
      root: f.mainRoot, pin: intent.pin, scopeHash: intent.scopeHash, verifiedRevision: 3, revokedAt: null,
      transactionId: intent.id, ownedBlockHashes: intent.ownedBlockHashes, approval: interactiveConsent,
    };
    record.revision = 3;
    record.worktrees[0]!.state = 'active';
    record.checkoutIntent = null;
    record.checkoutReceipts = [oldReceipt];
    writeFileSync(f.path, JSON.stringify(record));
    const { input, edits } = checkout(f.mainRoot);
    const localScope = { ...f.scope, setupPolicy: 'local-config-v1' } as Scope;
    await transact(f, async w => {
      expect(w.read()?.checkoutReceipts).toEqual([oldReceipt]);
      expect(w.revoke(3)).toMatchObject({ enabled: false, revokedAt: 4, cleanupPending: [f.mainRoot], checkoutReceipts: [oldReceipt] });
      expect(w.cleaned(4, f.mainRoot)).toMatchObject({ revision: 5, revokedAt: 4, cleanupPending: [], checkoutReceipts: [oldReceipt] });
      const before = readFileSync(f.path);
      expect(() => w.prepare(5, f.mainRoot, f.capability, localScope, undefined, input)).toThrow(/requires fresh consent after revocation/i);
      expect(readFileSync(f.path)).toEqual(before);
      const pending = w.prepare(5, f.mainRoot, f.capability, localScope, interactiveConsent, input);
      expect(pending.checkoutReceipts).toEqual([oldReceipt]);
      expect(pending.checkoutIntent).toMatchObject({ previousPin: oldReceipt.pin, previousReceiptHash: sha256(JSON.stringify(oldReceipt)), revokedAt: 4 });
      const activated = await complete(w, pending.revision, f.mainRoot, edits);
      expect(activated.checkoutReceipts).toEqual([{
        ...oldReceipt, transactionId: pending.checkoutIntent!.id, scopeHash: pending.scopes[0]!.scopeHash, verifiedRevision: 8, revokedAt: 4,
        verificationKind: 'local-file',
      }]);
      expect(activated.scopes[0]!.setupPolicy).toBe('local-config-v1');
      expect(activated.scopes[0]!.scopeHash).not.toBe(oldReceipt.scopeHash);
      expect(await readAdmission(f.path, f.mainRoot, pin)).toMatchObject({ root: f.mainRoot, registration: activated });
    });
  });

  test('round-trips a parsed binding and its scope at a different pin through a new registration', async () => {
    const f = fixture();
    await active(f);
    const previous = parseProtectedRecord(JSON.parse(readFileSync(f.path, 'utf8')));
    const widerBinding = { ...previous, extra: 'must stay out of the new registration' };
    const binding: ProjectBinding = widerBinding;
    const scope: Scope = previous.scopes[0]!;
    const other = { ...f.capability, version: '2.0.0', digest: 'b'.repeat(64) };
    const dataRoot = join(f.base, 'other-data');
    mkdirSync(dataRoot);
    await transact({ ...f, path: projectRegistrationPath(dataRoot, binding), dataRoot, binding }, w => {
      const initial = w.prepare(null, f.mainRoot, f.capability, f.scope, interactiveConsent);
      expect(initial).not.toHaveProperty('extra');
      const next = w.prepare(initial.revision, f.mainRoot, other, scope, interactiveConsent);
      expect(w.read()).toEqual(next);
      expect(next.scopes.find(entry => entry.version === other.version)).toEqual({
        version: other.version, digest: other.digest, ...f.scope,
        scopeHash: scopeHashFor(binding, other, f.scope), ...interactiveConsent,
      });
    });
  });

  test('replaces the common directory identity only after explicit offline revoke and fresh consent', async () => {
    const f = fixture();
    const other = { ...f.capability, version: '2.0.0', digest: 'b'.repeat(64) };
    await active(f);
    await transact(f, w => install(w, 3, f.linked, other, f.scope, interactiveConsent));
    const metadata = f.binding.gitCommonDir;
    const oldStat = lstatSync(metadata, { bigint: true });
    const oldIdentity = { dev: String(oldStat.dev), ino: String(oldStat.ino) };
    renameSync(metadata, join(f.base, 'owned-offline-git'));
    mkdirSync(metadata);
    const newStat = lstatSync(metadata, { bigint: true });
    const newIdentity = { dev: String(newStat.dev), ino: String(newStat.ino) };
    const newBinding = { ...f.binding, gitCommonIdentity: newIdentity };
    f.binding = newBinding;
    expect(newIdentity).not.toEqual(oldIdentity);
    expect(projectRegistrationPath(f.dataRoot, f.binding)).toBe(f.path);
    renameSync(metadata, join(f.base, 'owned-not-yet-online-git'));
    renameSync(f.linked, join(f.base, 'owned-offline-linked'));
    await transact(f, w => {
      const before = readFileSync(f.path);
      expect(() => w.activate(6, f.mainRoot)).toThrow(/conflict.*metadata identity/i);
      expect(() => w.prepare(6, f.mainRoot, f.capability, f.scope, interactiveConsent)).toThrow(/conflict.*metadata identity/i);
      expect(readFileSync(f.path)).toEqual(before);
      expect(w.revoke(6)).toMatchObject({ gitCommonIdentity: oldIdentity, revokedAt: 7, scopes: [], cleanupPending: [f.mainRoot, f.linked] });
      expect(w.cleaned(7, f.mainRoot).cleanupPending).toEqual([f.linked]);
    });
    renameSync(join(f.base, 'owned-not-yet-online-git'), metadata);
    await transact(f, async w => {
      expect(() => w.prepare(8, f.mainRoot, f.capability, f.scope)).toThrow(/consent/i);
      const { input, edits } = checkout(f.mainRoot);
      const prepared = w.prepare(8, f.mainRoot, f.capability, f.scope, nativeConsent, input);
      expect(prepared).toMatchObject({ gitCommonIdentity: newIdentity, revokedAt: 7, cleanupPending: [f.linked] });
      expect(prepared.scopes.map(s => s.version)).toEqual([pin.version]);
      expect((await complete(w, 9, f.mainRoot, edits)).worktrees.map(t => [t.version, t.state])).toEqual([[pin.version, 'active'], [other.version, 'pending']]);
    });
  });

  test.skipIf(process.platform !== 'win32')('rejects a case-folded project lock collision between trusted bindings (injected)', async () => {
    const f = fixture();
    await active(f);
    const secondMetadata = join(f.linked, '.git');
    mkdirSync(secondMetadata);
    const { dev, ino } = lstatSync(secondMetadata, { bigint: true });
    const distinctBinding = {
      ...f.binding, mainRoot: join(f.base, 'MAIN'), gitCommonDir: join(f.base, 'MAIN', '.git'),
      gitCommonIdentity: { dev: String(dev), ino: String(ino) },
    };
    // Inject the shape a trusted harness would supply on a case-sensitive Windows directory.
    expect(projectIdFor(distinctBinding)).toBe(projectIdFor(f.binding));
    await expect(withProjectWriter(f.dataRoot, distinctBinding, w => w.activate(3, distinctBinding.mainRoot))).rejects.toThrow(/conflict.*binding identity/i);
  });

  test('publishes linked-first pending inventory then activates only that checkout', async () => {
    const f = fixture();
    await transact(f, async w => {
      expect(w.read()).toBeNull();
      expect(() => w.prepare(null, f.linked, f.capability, f.scope)).toThrow(/consent/i);
      const { input, edits } = checkout(f.linked);
      const pending = w.prepare(null, f.linked, f.capability, f.scope, interactiveConsent, input);
      expect(pending.revision).toBe(1);
      expect(pending.worktrees).toEqual([
        { root: f.mainRoot, configPath: join(f.mainRoot, '.codex', 'config.toml'), ...pin, state: 'pending' },
        { root: f.linked, configPath: join(f.linked, '.codex', 'config.toml'), ...pin, state: 'pending' },
      ]);
      const enabled = await complete(w, 1, f.linked, edits);
      expect(enabled.revision).toBe(3);
      expect(enabled.worktrees.map(t => t.state)).toEqual(['pending', 'active']);
      expect(w.read()).toEqual(enabled);
    });
  });

  test.each([
    [{ source: 'interactive-user' }, /operator assumption/i],
    [{ source: 'native-host-approval', operatorAssumption: 'custom' }, /operator assumption/i],
    [{ source: 'proposal-hash', operatorAssumption: ':workspace' }, /consent source/i],
  ] as const)('requires complete approval attribution before creating a record (%j)', async (consent, error) => {
    const f = fixture();
    await transact(f, w => {
      expect(() => w.prepare(null, f.mainRoot, f.capability, f.scope, consent as typeof interactiveConsent)).toThrow(error);
      expect(w.read()).toBeNull();
    });
  });

  test('protects all returned objects and input references from changing the transaction', async () => {
    const f = fixture();
    await transact(f, async w => {
      const { input, edits } = checkout(f.mainRoot);
      const pending = w.prepare(null, f.mainRoot, f.capability, f.scope, interactiveConsent, input);
      pending.worktrees[0]!.state = 'active'; pending.scopes[0]!.nodeExecutable = 'mutated';
      const first = w.read()!;
      first.capabilities[0]!.reviewers[0]!.executable = 'mutated';
      f.scope.nodeExecutable = 'input-mutated'; f.capability.reviewers[0]!.executable = 'input-mutated';
      expect(w.read()!.worktrees[0]!.state).toBe('pending');
      expect(w.read()!.scopes[0]!.nodeExecutable).toBe(realpathSync.native(process.execPath));
      expect(w.read()!.capabilities[0]!.reviewers[0]!.executable).toBe(join(f.base, 'owned-inert-reviewer.exe'));
      expect((await complete(w, 1, f.mainRoot, edits)).revision).toBe(3);
    });
  });

  test('does not advance identical pending prepare, active activate, or disabled revoke; rejects stale repeats', async () => {
    const f = fixture();
    await transact(f, async w => {
      const { input, edits } = checkout(f.mainRoot);
      const pending = w.prepare(null, f.mainRoot, f.capability, f.scope, interactiveConsent, input);
      expect(w.prepare(1, f.mainRoot, f.capability, f.scope, undefined, input)).toEqual(pending);
      expect(() => w.prepare(null, f.mainRoot, f.capability, f.scope)).toThrow(/conflict.*revision/i);
      expect(() => w.activate(1, f.mainRoot)).toThrow(/complete verified checkout intent/i);
      const activated = await complete(w, 1, f.mainRoot, edits);
      expect(w.activate(3, f.mainRoot)).toEqual(activated);
      expect(() => w.activate(1, f.mainRoot)).toThrow(/conflict.*revision/i);
      const revoked = w.revoke(3);
      expect(w.revoke(4)).toEqual(revoked);
      expect(() => w.revoke(3)).toThrow(/conflict.*revision/i);
      const cleaned = w.cleaned(4, f.mainRoot);
      expect(cleaned.revision).toBe(5);
      expect(w.revoke(5)).toEqual(cleaned);
      expect(cleaned.revokedAt).toBe(4);
      expect(w.cleaned(5, f.mainRoot)).toEqual(cleaned);
      expect(() => w.cleaned(4, f.mainRoot)).toThrow(/conflict.*revision/i);
    });
  });

  test('requires local-file proof for a new activation and persists its provenance', async () => {
    const f = fixture();
    await transact(f, w => {
      const { input } = checkout(f.mainRoot);
      const pending = w.prepare(null, f.mainRoot, f.capability, f.scope, interactiveConsent, input);
      const written = w.checkpoint(pending.revision, f.mainRoot, 1);
      const assertion = { transactionId: pending.checkoutIntent!.id, assertCheckoutCurrent() {} };

      expect(() => w.activate(written.revision, f.mainRoot, assertion as never)).toThrow(/local-file|verification kind/i);
      expect(() => w.activate(written.revision, f.mainRoot, { ...assertion, kind: 'native-config' } as never)).toThrow(/local-file|verification kind/i);
      expect(w.read()).toMatchObject({ revision: 2, worktrees: [{ state: 'pending' }], checkoutReceipts: [], checkoutIntent: { completed: 1 } });

      const activated = w.activate(written.revision, f.mainRoot, { ...assertion, kind: 'local-file' });
      expect(activated.checkoutReceipts).toEqual([{
        root: f.mainRoot,
        pin: pending.checkoutIntent!.pin,
        scopeHash: pending.checkoutIntent!.scopeHash,
        verifiedRevision: 3,
        revokedAt: null,
        transactionId: pending.checkoutIntent!.id,
        ownedBlockHashes: pending.checkoutIntent!.ownedBlockHashes,
        approval: interactiveConsent,
        verificationKind: 'local-file',
      }]);
      expect(w.activate(3, f.mainRoot)).toEqual(activated);
    });
  });

  test('marks active setup pending before config changes and preserves other runtime pins', async () => {
    const f = fixture();
    const other = { ...f.capability, version: '2.0.0', digest: 'b'.repeat(64) };
    await active(f);
    await transact(f, async w => {
      await install(w, 3, f.linked, f.capability, f.scope);
      await install(w, 6, f.mainRoot, other, f.scope, nativeConsent);
      const { input } = checkout(f.mainRoot);
      const repeat = w.prepare(9, f.mainRoot, other, f.scope, undefined, input);
      expect(repeat.revision).toBe(10);
      expect(repeat.worktrees.map(t => [t.version, t.state])).toEqual([['2.0.0', 'pending'], ['1.2.3', 'active']]);
      expect(repeat.capabilities.map(c => c.version)).toEqual(['1.2.3', '2.0.0']);
      expect(repeat.scopes.map(s => s.source)).toEqual(['interactive-user', 'native-host-approval']);
      expect(w.prepare(10, f.mainRoot, other, f.scope, undefined, input)).toEqual(repeat);
    });
  });

  test('requires fresh consent for capability or scope changes and invalidates all matching pins', async () => {
    const f = fixture();
    const independent = join(f.base, 'independent');
    mkdirSync(independent);
    const other = { ...f.capability, digest: 'b'.repeat(64) };
    await active(f);
    await transact(f, async w => {
      await install(w, 3, f.linked, f.capability, f.scope);
      const before = await install(w, 6, independent, other, f.scope, interactiveConsent);
      const executable = join(f.base, 'new-inert-reviewer.exe');
      const changed = { ...f.capability, reviewers: [{ ...f.capability.reviewers[0]!, executable }] };
      expect(() => w.prepare(9, f.mainRoot, changed, f.scope)).toThrow('project writer conflict: scope requires fresh consent');
      const { input, edits } = checkout(f.mainRoot);
      const next = w.prepare(9, f.mainRoot, changed, f.scope, nativeConsent, input);
      expect(next.worktrees.map(t => t.state)).toEqual(['pending', 'pending', 'active']);
      expect(next.scopes.find(entry => entry.digest === other.digest)).toEqual(before.scopes.find(entry => entry.digest === other.digest));
      expect(next.scopes.find(entry => entry.digest === pin.digest)).toMatchObject(nativeConsent);
      expect(next.capabilities[0]!.reviewers[0]!.executable).toBe(executable);
      await complete(w, 10, f.mainRoot, edits);
      const nodeChanged = { ...f.scope, nodeExecutable: join(f.base, 'new-node.exe') };
      expect(() => w.prepare(12, f.mainRoot, changed, nodeChanged)).toThrow('project writer conflict: scope requires fresh consent');
      const changedNode = w.prepare(12, f.mainRoot, changed, nodeChanged, interactiveConsent);
      expect(changedNode.scopes.find(entry => entry.digest === pin.digest)).toMatchObject({ nodeExecutable: nodeChanged.nodeExecutable, ...interactiveConsent });
      expect(changedNode.worktrees.map(t => t.state)).toEqual(['pending', 'pending', 'active']);
    });
  });

  test('revokes offline inventory atomically and cannot resurrect it through another checkout', async () => {
    const f = fixture();
    await active(f);
    await transact(f, async w => {
      await install(w, 3, f.linked, f.capability, f.scope);
      renameSync(f.linked, join(f.base, 'owned-offline-linked'));
      const revoked = w.revoke(6);
      expect(revoked).toMatchObject({ revision: 7, enabled: false, revokedAt: 7, scopes: [], cleanupPending: [f.mainRoot, f.linked] });
      expect(revoked.worktrees.map(t => t.state)).toEqual(['pending', 'pending']);
    });
    await transact(f, async w => {
      expect(w.read()!.cleanupPending).toEqual([f.mainRoot, f.linked]);
      w.cleaned(7, f.mainRoot);
      expect(() => w.prepare(8, f.mainRoot, f.capability, f.scope)).toThrow(/consent/i);
      const reenabled = await install(w, 8, f.mainRoot, f.capability, f.scope, nativeConsent);
      expect(reenabled).toMatchObject({ enabled: true, revokedAt: 7, cleanupPending: [f.linked] });
      expect(reenabled.worktrees.map(t => t.state)).toEqual(['active', 'pending']);
      expect(() => w.activate(6, f.linked)).toThrow(/conflict.*revision/i);
      expect(reenabled.worktrees.map(t => t.root)).toEqual([f.mainRoot, f.linked]);
    });
  });

  test('renewing checkout A does not consent to restoration of previously revoked checkout B', async () => {
    const f = fixture();
    const newRoot = join(f.base, 'never-registered');
    mkdirSync(newRoot);
    await active(f);
    await transact(f, async w => {
      await install(w, 3, f.linked, f.capability, f.scope);
      w.revoke(6);
    });
    const bytes = Buffer.from('# inert fixture config only\n');
    const linkedConfig = join(f.linked, '.codex', 'config.toml');
    const inode = lstatSync(linkedConfig, { bigint: true }).ino;
    await transact(f, async w => {
      const renewed = await install(w, 7, f.mainRoot, f.capability, f.scope, nativeConsent);
      expect(renewed).toMatchObject({ revision: 10, revokedAt: 7, cleanupPending: [f.linked] });
      const b = checkout(f.linked);
      expect(() => w.prepare(10, f.linked, f.capability, f.scope, undefined, b.input)).toThrow(/checkout restoration requires fresh consent/i);
      expect(w.read()).toEqual(renewed);
      expect(readFileSync(linkedConfig)).toEqual(bytes);
      const restored = await install(w, 10, f.linked, f.capability, f.scope, interactiveConsent);
      expect(restored).toMatchObject({ revision: 13, revokedAt: 7, cleanupPending: [] });
      expect(restored.checkoutReceipts.find(entry => entry.root === f.linked)).toMatchObject({ verifiedRevision: 13, revokedAt: 7, approval: interactiveConsent });
      expect(readFileSync(linkedConfig)).toEqual(bytes);
      expect(lstatSync(linkedConfig, { bigint: true }).ino).toBe(inode);
      const newCheckout = await install(w, 13, newRoot, f.capability, f.scope);
      expect(newCheckout.checkoutReceipts.find(entry => entry.root === newRoot)).toMatchObject({ verifiedRevision: 16, revokedAt: 7, approval: null });
    });
  });

  test('changes Git only after explicit revoke and new consent, retaining old pending pins and cleanup', async () => {
    const f = fixture();
    const other = { ...f.capability, version: '2.0.0', digest: 'b'.repeat(64) };
    await active(f);
    await transact(f, w => install(w, 3, f.linked, other, f.scope, interactiveConsent));
    const oldGit = f.binding.gitExecutable;
    const newGit = join(f.base, 'owned-inert-git-moved.exe');
    renameSync(oldGit, newGit); // This is the owned inert fixture, never the system Git executable.
    f.binding = { ...f.binding, gitExecutable: newGit };
    expect(projectRegistrationPath(f.dataRoot, f.binding)).toBe(f.path);
    await transact(f, async w => {
      expect(w.read()!.gitExecutable).toBe(oldGit);
      const before = readFileSync(f.path);
      expect(() => w.prepare(6, f.mainRoot, f.capability, f.scope, interactiveConsent)).toThrow(/conflict.*Git/i);
      expect(() => w.activate(6, f.mainRoot)).toThrow(/conflict.*Git/i);
      expect(readFileSync(f.path)).toEqual(before);
      const revoked = w.revoke(6);
      expect(revoked.gitExecutable).toBe(oldGit);
      expect(revoked.scopes).toEqual([]);
      expect(() => w.prepare(7, f.mainRoot, f.capability, f.scope)).toThrow(/consent/i);
      const { input, edits } = checkout(f.mainRoot);
      const prepared = w.prepare(7, f.mainRoot, f.capability, f.scope, nativeConsent, input);
      expect(prepared.gitExecutable).toBe(newGit);
      expect(prepared.scopes.map(s => [s.version, s.digest])).toEqual([['1.2.3', 'a'.repeat(64)]]);
      const activated = await complete(w, 8, f.mainRoot, edits);
      expect(activated.cleanupPending).toEqual([f.linked]);
      expect(activated.revokedAt).toBe(7);
      expect(activated.worktrees.map(t => [t.version, t.state])).toEqual([['1.2.3', 'active'], ['2.0.0', 'pending']]);
      expect(() => w.activate(10, f.linked)).toThrow(/scope/i);
    });
  });
});

describe('transaction pinning and safe publication', () => {
  test.each(['prepare', 'activate', 'revoke', 'cleaned'] as const)('rejects same-revision foreign bytes before %s including unchanged results', async operation => {
    const f = fixture();
    await active(f);
    await transact(f, w => {
      const original = w.read()!;
      const foreign = Buffer.from(`${JSON.stringify(original, null, 2)}\n`);
      writeFileSync(f.path, foreign);
      const calls = {
        prepare: () => w.prepare(3, f.mainRoot, f.capability, f.scope),
        activate: () => w.activate(3, f.mainRoot),
        revoke: () => w.revoke(3),
        cleaned: () => w.cleaned(3, f.mainRoot),
      };
      expect(calls[operation]).toThrow(/conflict.*bytes|conflict.*hash/i);
      expect(readFileSync(f.path)).toEqual(foreign);
      expect(original.revision).toBe(3);
    });
  });

  test('pins bytes on callback entry before the first read', async () => {
    const f = fixture();
    await active(f);
    await transact(f, w => {
      const foreign = `${readFileSync(f.path, 'utf8')}\n`;
      writeFileSync(f.path, foreign);
      expect(() => w.revoke(3)).toThrow(/conflict.*bytes|conflict.*hash/i);
      expect(readFileSync(f.path, 'utf8')).toBe(foreign);
    });
  });

  test('checks bytes before identical pending prepare and disabled revoke', async () => {
    const f = fixture();
    await transact(f, w => w.prepare(null, f.mainRoot, f.capability, f.scope, interactiveConsent));
    await transact(f, w => {
      const foreign = `${readFileSync(f.path, 'utf8')}\n`;
      writeFileSync(f.path, foreign);
      expect(() => w.prepare(1, f.mainRoot, f.capability, f.scope)).toThrow(/conflict.*bytes/i);
      expect(readFileSync(f.path, 'utf8')).toBe(foreign);
    });
    await transact(f, w => w.revoke(1));
    await transact(f, w => {
      const foreign = `${readFileSync(f.path, 'utf8')}\n`;
      writeFileSync(f.path, foreign);
      expect(() => w.revoke(2)).toThrow(/conflict.*bytes/i);
      expect(readFileSync(f.path, 'utf8')).toBe(foreign);
    });
  });

  test('does not adopt a foreign file created after an absent callback entry', async () => {
    const f = fixture();
    await transact(f, w => {
      mkdirSync(dirname(f.path), { recursive: true });
      writeFileSync(f.path, 'foreign bytes');
      expect(() => w.prepare(null, f.mainRoot, f.capability, f.scope, interactiveConsent)).toThrow(/conflict.*bytes/i);
      expect(readFileSync(f.path, 'utf8')).toBe('foreign bytes');
    });
  });

  test('detects a foreign record published after temporary write without rolling it back', async () => {
    const f = fixture();
    await active(f);
    await transact(f, w => {
      const foreign = `${readFileSync(f.path, 'utf8')}\n`;
      faults.afterTemporary = () => writeFileSync(f.path, foreign);
      expect(() => w.revoke(3)).toThrow(/conflict.*bytes|conflict.*hash/i);
      expect(readFileSync(f.path, 'utf8')).toBe(foreign);
    });
  });

  test('refuses modified temporary bytes and leaves the active registration intact', async () => {
    const f = fixture();
    await active(f);
    const before = readFileSync(f.path);
    await transact(f, w => {
      faults.afterTemporary = path => writeFileSync(path, 'foreign temporary');
      expect(() => w.revoke(3)).toThrow(/temporary|bytes|hash/i);
      expect(readFileSync(f.path)).toEqual(before);
    });
  });

  test('refuses an equal-byte registration stage with a different physical identity', async () => {
    const f = fixture();
    await active(f);
    const before = readFileSync(f.path);
    const retired = join(f.base, 'owned-original-stage');
    let lookalike!: string;
    let proposed!: Buffer;
    await transact(f, w => {
      faults.afterTemporary = path => {
        lookalike = path;
        proposed = readFileSync(path);
        renameSync(path, retired);
        writeFileSync(path, proposed);
      };
      expect(() => w.revoke(3)).toThrow(/temporary.*identity/i);
      expect(readFileSync(f.path)).toEqual(before);
    });
    expect(readFileSync(lookalike)).toEqual(proposed);
    expect(readFileSync(retired)).toEqual(proposed);
    expect(lstatSync(lookalike, { bigint: true }).ino).not.toBe(lstatSync(retired, { bigint: true }).ino);
  });

  test('refuses a same-spelling replacement of the protected registration parent', async () => {
    const f = fixture();
    await active(f);
    const before = readFileSync(f.path);
    const parent = dirname(f.path);
    const moved = join(f.base, 'owned-original-parent');
    let lookalike!: string;
    let proposed!: Buffer;
    await transact(f, w => {
      faults.afterTemporary = path => {
        lookalike = path;
        proposed = readFileSync(path);
        renameSync(parent, moved);
        mkdirSync(parent);
        writeFileSync(f.path, before);
        writeFileSync(path, proposed);
      };
      expect(() => w.revoke(3)).toThrow(/registration parent identity/i);
      expect(readFileSync(f.path)).toEqual(before);
    });
    expect(readFileSync(join(moved, 'registration.json'))).toEqual(before);
    expect(readFileSync(lookalike)).toEqual(proposed);
    expect(readFileSync(join(moved, lookalike.slice(parent.length + 1)))).toEqual(proposed);
  });

  test('rechecks staged bytes after the final previous-record observation', async () => {
    const f = fixture();
    await active(f);
    const before = readFileSync(f.path);
    await transact(f, w => {
      faults.afterTemporary = temporary => {
        faults.afterRegistrationRead = { path: f.path, action: () => writeFileSync(temporary, 'late foreign temporary') };
      };
      expect(() => w.revoke(3)).toThrow(/temporary.*bytes/i);
      expect(readFileSync(f.path)).toEqual(before);
    });
  });

  test('refuses a late destination hard link and preserves the exact old bytes', async () => {
    const f = fixture();
    await active(f);
    const before = readFileSync(f.path);
    await transact(f, w => {
      faults.afterTemporary = () => linkSync(f.path, join(f.base, 'owned-late-registration-link'));
      expect(() => w.revoke(3)).toThrow(/hard link/i);
      expect(readFileSync(f.path)).toEqual(before);
    });
  });

  test('refuses a late directory-to-file ancestor substitution without changing either record', async () => {
    const f = fixture();
    await active(f);
    const before = readFileSync(f.path);
    const moved = join(f.base, 'owned-moved-project');
    await transact(f, w => {
      faults.afterTemporary = () => {
        renameSync(dirname(f.path), moved);
        writeFileSync(dirname(f.path), 'foreign replacement');
      };
      expect(() => w.revoke(3)).toThrow(/symbolic|unsafe|canonical/i);
      expect(readFileSync(join(moved, 'registration.json'))).toEqual(before);
      expect(readFileSync(dirname(f.path), 'utf8')).toBe('foreign replacement');
    });
  });

  test('refuses a lost lease after staging without replacing registration or the new owner', async () => {
    const f = fixture();
    await active(f);
    const before = readFileSync(f.path);
    const ownerPath = join(f.dataRoot, 'locks', 'projects', projectIdFor(f.binding), 'owner.json');
    let foreign = '';
    await expect(withProjectWriter(f.dataRoot, f.binding, w => {
      faults.afterTemporary = () => {
        const owner = JSON.parse(readFileSync(ownerPath, 'utf8')) as { pid: number; token: string; state: string };
        foreign = JSON.stringify({ ...owner, token: '11111111-1111-4111-8111-111111111111' });
        writeFileSync(ownerPath, foreign);
      };
      expect(() => w.revoke(3)).toThrow(/ownership changed/i);
      expect(readFileSync(f.path)).toEqual(before);
    })).rejects.toThrow(/ownership changed/i);
    expect(readFileSync(ownerPath, 'utf8')).toBe(foreign);
  });

  test('refuses a lost lease during the second staged read before rename', async () => {
    const f = fixture();
    await active(f);
    const before = readFileSync(f.path);
    const ownerPath = join(f.dataRoot, 'locks', 'projects', projectIdFor(f.binding), 'owner.json');
    let foreign = '';
    await expect(withProjectWriter(f.dataRoot, f.binding, w => {
      faults.afterTemporary = temporary => {
        faults.afterStagedRead = { path: temporary, remaining: 2, action: () => {
          const owner = JSON.parse(readFileSync(ownerPath, 'utf8')) as { pid: number; token: string; state: string };
          foreign = JSON.stringify({ ...owner, token: '22222222-2222-4222-8222-222222222222' });
          writeFileSync(ownerPath, foreign);
        } };
      };
      expect(() => w.revoke(3)).toThrow(/ownership changed/i);
    })).rejects.toThrow(/ownership changed/i);
    expect(readFileSync(f.path)).toEqual(before);
    expect(readFileSync(ownerPath, 'utf8')).toBe(foreign);
  });

  test('leaves an unchanged active snapshot when atomic replacement fails', async () => {
    const f = fixture();
    await active(f);
    const before = readFileSync(f.path);
    await transact(f, w => {
      faults.failRename = true;
      expect(() => w.revoke(3)).toThrow(/fixture rename failure/);
      expect(readFileSync(f.path)).toEqual(before);
      faults.failRename = false;
      expect(w.read()!.revision).toBe(3);
      expect(w.revoke(3).revision).toBe(4);
    });
  });

  test.each([
    ['v1', '{"schemaVersion":1}', /unsupported.*schema/i],
    ['corrupt JSON', '{', /invalid.*JSON/i],
  ] as const)('does not overwrite %s', async (_label, bytes, message) => {
    const f = fixture();
    mkdirSync(dirname(f.path), { recursive: true }); writeFileSync(f.path, bytes);
    await expect(withProjectWriter(f.dataRoot, f.binding, w => w.revoke(1))).rejects.toThrow(message);
    expect(readFileSync(f.path, 'utf8')).toBe(bytes);
  });

  test('leaves prior standard-contract-v1 consent untouched instead of migrating or renewing it', async () => {
    const f = fixture();
    await active(f);
    const previous = JSON.parse(readFileSync(f.path, 'utf8'));
    previous.scopes[0].setupPolicy = 'standard-contract-v1';
    const bytes = JSON.stringify(previous) + '\n';
    writeFileSync(f.path, bytes);
    let entered = false;
    await expect(transact(f, w => {
      entered = true;
      return w.prepare(3, f.mainRoot, f.capability, f.scope, interactiveConsent);
    })).rejects.toThrow(/unsupported protected setup policy/i);
    expect(entered).toBe(false);
    expect(readFileSync(f.path, 'utf8')).toBe(bytes);
  });

  test('rejects directory registration and hard-linked registration at entry', async () => {
    const directory = fixture();
    mkdirSync(directory.path, { recursive: true });
    await expect(withProjectWriter(directory.dataRoot, directory.binding, w => w.read())).rejects.toThrow(/unsafe|regular|file/i);
    const f = fixture();
    await active(f);
    linkSync(f.path, join(f.base, 'owned-registration-link'));
    await expect(withProjectWriter(f.dataRoot, f.binding, w => w.read())).rejects.toThrow(/hard link/i);
  });

  test('rejects overflow before writing and permits unchanged operations at the maximum revision', async () => {
    const f = fixture();
    await active(f);
    const max = JSON.parse(readFileSync(f.path, 'utf8')) as ProtectedRecord;
    max.revision = Number.MAX_SAFE_INTEGER;
    writeFileSync(f.path, JSON.stringify(max));
    const before = readFileSync(f.path);
    await transact(f, w => {
      expect(w.activate(Number.MAX_SAFE_INTEGER, f.mainRoot)).toEqual(max);
      expect(() => w.revoke(Number.MAX_SAFE_INTEGER)).toThrow(/revision.*overflow/i);
      expect(readFileSync(f.path)).toEqual(before);
    });
  });

  test('closes saved writers with their lease and rejects malformed expected revisions', async () => {
    const f = fixture();
    let saved!: ProjectWriter;
    await transact(f, w => {
      saved = w;
      expect(() => w.prepare(Number.NaN, f.mainRoot, f.capability, f.scope, interactiveConsent)).toThrow(/revision/i);
      expect(w.read()).toBeNull();
    });
    expect(() => saved.read()).toThrow(/lease|closed/i);
    expect(() => saved.prepare(null, f.mainRoot, f.capability, f.scope, interactiveConsent)).toThrow(/lease|closed/i);
  });

  test('uses one project lock across Git paths and package versions', async () => {
    const f = fixture();
    await active(f);
    const result = await withProjectWriter(f.dataRoot, f.binding, async w => {
      const moved = { ...f.binding, gitExecutable: join(f.base, 'other-owned-git.exe') };
      expect(await withProjectWriter(f.dataRoot, moved, () => { throw new Error('competing callback must not run'); })).toEqual({ status: 'busy' });
      expect(w.read()!.revision).toBe(3);
    });
    expect(result.status).toBe('ok');
  }, 10_000);
});

describe('real admission across publication and revoke', () => {
  test.each(['no-cutoff', 'active-cleanup'] as const)('rejects inconsistent %s cleanup before preparing input or calling reviewer', async kind => {
    const f = fixture();
    const gitExecutable = realpathSync.native(resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true, env: gitEnvironment() }).trim(), process.platform === 'win32' ? 'git.exe' : 'git'));
    execFileSync(gitExecutable, ['init', '-q', '-b', 'main'], { cwd: f.mainRoot, windowsHide: true, env: gitEnvironment() });
    f.binding = { ...f.binding, gitExecutable };
    await active(f);
    const record = JSON.parse(readFileSync(f.path, 'utf8')) as ProtectedRecord;
    record.cleanupPending = [f.mainRoot];
    if (kind === 'no-cutoff') record.worktrees[0]!.state = 'pending';
    else {
      record.revokedAt = 1;
      record.checkoutReceipts[0]!.revokedAt = 1;
    }
    const bytes = JSON.stringify(record);
    writeFileSync(f.path, bytes);
    const prepareReview = vi.fn(async (): Promise<PreparedReview> => { throw new Error('must not prepare'); });
    const runClaudeReview = vi.fn(async (): Promise<ClaudeReviewResult> => { throw new Error('must not review'); });
    await expect(serveMcp({ registrationPath: f.path, cwd: f.mainRoot, identity: pin, neutralCwd: f.base,
      input: new PassThrough(), output: new PassThrough() }, { prepareReview, runClaudeReview })).rejects.toThrow(/cleanup.*cutoff.*pending/i);
    await expect(transact(f, w => w.read())).rejects.toThrow(/cleanup.*cutoff.*pending/i);
    expect(readFileSync(f.path, 'utf8')).toBe(bytes);
    expect(prepareReview).not.toHaveBeenCalled();
    expect(runClaudeReview).not.toHaveBeenCalled();
  });

  test('makes zero reviewer calls before consent, while pending, and after revoke', async () => {
    const f = fixture();
    const gitExecutable = realpathSync.native(resolve(execFileSync('git', ['--exec-path'], {
      encoding: 'utf8', windowsHide: true, env: gitEnvironment(),
    }).trim(), process.platform === 'win32' ? 'git.exe' : 'git'));
    execFileSync(gitExecutable, ['init', '-q', '-b', 'main'], { cwd: f.mainRoot, windowsHide: true, env: gitEnvironment() });
    f.binding = { ...f.binding, gitExecutable };
    const neutralCwd = join(f.base, 'neutral');
    mkdirSync(neutralCwd);
    const prepareReview = vi.fn(async (): Promise<PreparedReview> => ({
      mode: 'diff', author: 'codex', commits: { head: 'b'.repeat(40) }, coverage: [], text: 'fixture',
      inputSha256: 'c'.repeat(64),
    }));
    const runClaudeReview = vi.fn(async (): Promise<ClaudeReviewResult> => {
      throw new Error('inert fixture: reviewer must not start');
    });
    const start = (input: PassThrough, output: PassThrough) =>
      serveMcp({ registrationPath: f.path, cwd: f.mainRoot, identity: pin, neutralCwd, input, output }, { prepareReview, runClaudeReview });

    await transact(f, w => {
      expect(() => w.prepare(null, f.mainRoot, f.capability, f.scope)).toThrow('fresh consent required for new registration');
    });
    await expect(start(new PassThrough(), new PassThrough())).rejects.toThrow(/ENOENT/);
    expect(runClaudeReview).toHaveBeenCalledTimes(0);

    await active(f);
    const input = new PassThrough();
    const output = new PassThrough();
    const responses = output[Symbol.asyncIterator]();
    const done = start(input, output);
    const send = (value: unknown) => input.write(JSON.stringify(value) + '\n');
    const review = (id: number) => send({
      jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'cross_review', arguments: { author: 'codex', kind: 'code', base: 'main', head: 'HEAD' } },
    });
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(JSON.parse(String((await responses.next()).value))).toMatchObject({ id: 1, result: {} });
      await transact(f, w => w.prepare(3, f.mainRoot, f.capability, f.scope));
      review(2);
      expect(JSON.parse(String((await responses.next()).value))).toMatchObject({
        id: 2, result: { isError: true, structuredContent: { status: 'needs-action', reason: 'cwd is not an active registered worktree' } },
      });
      expect(runClaudeReview).toHaveBeenCalledTimes(0);
      await transact(f, w => w.revoke(4));
      review(3);
      expect(JSON.parse(String((await responses.next()).value))).toMatchObject({
        id: 3, result: { isError: true, structuredContent: { status: 'needs-action', reason: 'registration is disabled' } },
      });
      expect(prepareReview).toHaveBeenCalledTimes(0);
      expect(runClaudeReview).toHaveBeenCalledTimes(0);
    } finally {
      input.end();
      output.end();
      await done;
    }
  });

  test('leaves crash pending denied, admits active under writer lock, then denies accessible checkout after offline revoke', async () => {
    const f = fixture();
    // Resolve and run the actual installed Git only in this fixture; it is never moved.
    const gitExecutable = realpathSync.native(resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true, env: gitEnvironment() }).trim(), process.platform === 'win32' ? 'git.exe' : 'git'));
    const run = (args: string[]) => execFileSync(gitExecutable, args, { cwd: f.mainRoot, windowsHide: true, env: gitEnvironment() });
    run(['init', '-q', '-b', 'main']);
    run(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture']);
    const realLinked = join(f.base, 'git-linked');
    run(['worktree', 'add', '-q', '-b', 'linked-fixture', realLinked]);
    f.binding = { ...f.binding, gitExecutable };
    await active(f);
    const { input, edits } = checkout(realLinked);
    await transact(f, w => {
      const previous = w.read()!;
      const pending = w.prepare(3, realLinked, f.capability, f.scope, undefined, input);
      expect(pending.revision).toBe(4);
      expect(pending.scopes).toEqual(previous.scopes);
    });
    mkdirSync(join(realLinked, '.codex')); writeFileSync(join(realLinked, '.codex', 'config.toml'), '# inert fixture config only\n');
    await expect(readAdmission(f.path, realLinked, pin)).rejects.toThrow(/active/i);
    await transact(f, async w => {
      await complete(w, 4, realLinked, edits);
      expect((await readAdmission(f.path, realLinked, pin)).root).toBe(realLinked);
      expect((await readAdmission(f.path, f.mainRoot, pin)).registration.revision).toBe(6);
      renameSync(realLinked, join(f.base, 'owned-offline-real-linked'));
      const revoked = w.revoke(6);
      expect(revoked.cleanupPending).toEqual([f.mainRoot, realLinked]);
      await expect(readAdmission(f.path, f.mainRoot, pin)).rejects.toThrow(/disabled/i);
    });
    expect(readdirSync(dirname(f.path))).toEqual(['registration.json']);
  });

  test('a long-lived server rejects a replaced Node scope before preparing input (mocked process transition)', async () => {
    const f = fixture();
    const gitExecutable = realpathSync.native(resolve(execFileSync('git', ['--exec-path'], {
      encoding: 'utf8', windowsHide: true, env: gitEnvironment(),
    }).trim(), process.platform === 'win32' ? 'git.exe' : 'git'));
    execFileSync(gitExecutable, ['init', '-q', '-b', 'main'], { cwd: f.mainRoot, windowsHide: true, env: gitEnvironment() });
    f.binding = { ...f.binding, gitExecutable };
    await active(f);

    const newNode = join(f.base, 'owned-inert-new-node.exe');
    writeFileSync(newNode, 'owned inert fixture representing a replacement Node executable');
    const neutralCwd = join(f.base, 'neutral');
    mkdirSync(neutralCwd);
    const prepareReview = vi.fn(async (): Promise<PreparedReview> => ({
      mode: 'diff', author: 'codex', commits: { head: 'b'.repeat(40) }, coverage: [], text: 'fixture',
      inputSha256: 'c'.repeat(64),
    }));
    const runClaudeReview = vi.fn(async (): Promise<ClaudeReviewResult> => ({
      report: 'No findings\nCROSS-REVIEW-RESULT: 0 findings', findings: 0, model: 'fixture',
      tools: [], mcpServers: [], toolUseCount: 0,
    }));
    const input = new PassThrough();
    const output = new PassThrough();
    const options = { registrationPath: f.path, cwd: f.mainRoot, identity: pin, neutralCwd };
    const start = (from: PassThrough, to: PassThrough) =>
      serveMcp({ ...options, input: from, output: to }, { prepareReview, runClaudeReview });
    const send = (stream: PassThrough, value: unknown): void => { stream.write(JSON.stringify(value) + '\n'); };
    const initialize = (stream: PassThrough): void => {
      send(stream, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
      send(stream, { jsonrpc: '2.0', method: 'notifications/initialized' });
    };
    const call = (stream: PassThrough): void => {
      send(stream, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cross_review', arguments: { author: 'codex', kind: 'code', base: 'main', head: 'HEAD' } } });
    };
    const responses = output[Symbol.asyncIterator]();
    const done = start(input, output);
    // Consume RPC messages one at a time so scope changes after the old server's startup.
    try {
      initialize(input);
      expect(JSON.parse(String((await responses.next()).value))).toMatchObject({ id: 1, result: {} });
      await transact(f, w => install(w, 3, f.mainRoot, f.capability, { ...f.scope, nodeExecutable: newNode }, interactiveConsent));
      call(input);
      const stale = JSON.parse(String((await responses.next()).value));
      expect(stale).toMatchObject({ id: 2, result: { isError: true, structuredContent: { status: 'needs-action', reason: expect.stringMatching(/running Node/i) } } });
      expect(prepareReview).not.toHaveBeenCalled();
      expect(runClaudeReview).not.toHaveBeenCalled();
    } finally {
      input.end();
      output.end();
      await done;
    }

    await expect(start(new PassThrough(), new PassThrough())).rejects.toThrow(/running Node/i);
    const initialNode = process.execPath;
    process.execPath = newNode;
    const freshInput = new PassThrough();
    const freshOutput = new PassThrough();
    const freshResponses = freshOutput[Symbol.asyncIterator]();
    const fresh = start(freshInput, freshOutput);
    try {
      initialize(freshInput);
      expect(JSON.parse(String((await freshResponses.next()).value))).toMatchObject({ id: 1, result: {} });
      call(freshInput);
      expect(JSON.parse(String((await freshResponses.next()).value))).toMatchObject({
        id: 2, result: { structuredContent: { status: 'completed', effectiveRoot: f.mainRoot, revision: 6 } },
      });
      expect(prepareReview).toHaveBeenCalledTimes(1);
      expect(runClaudeReview).toHaveBeenCalledTimes(1);
    } finally {
      freshInput.end();
      freshOutput.end();
      process.execPath = initialNode;
      await fresh;
    }
  });
});
