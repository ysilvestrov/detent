import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import type { CheckoutIntentInput, ProjectBinding, ProtectedRecord, Scope } from '../runtime/project-record.js';
import { checkoutTransactionId, parseProtectedRecord, projectIdFor, scopeHashFor } from '../runtime/project-record.js';
import { gitEnvironment } from '../mcp/registration.js';
import { projectRegistrationPath, withProjectWriter, type ProjectWriter } from '../runtime/project-writer.js';
import { applyCheckoutJournal, verifyAndActivateCheckoutJournal, type CheckoutEdit, type LocalCheckoutTarget, type LocalCheckoutVerification } from './checkout-journal.js';
import { planCodexConfig, planCodexConfigRestoration, planCodexConfigFromArchive } from './codex-config.js';
import type { CheckoutChildRequest } from './fixtures/checkout-journal-child.js';

const faults = vi.hoisted(() => ({
  afterStage: undefined as undefined | ((path: string) => void),
  afterStageRead: undefined as undefined | ((path: string) => void),
  afterRename: undefined as undefined | ((path: string) => void),
  afterRegistrationStage: undefined as undefined | (() => void),
}));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const opened = new Map<number, string>();
  return { ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      const path = String(args[0]);
      if (path.includes('.detent-checkout-') || /registration\.[^.]+\.tmp$/.test(path)) opened.set(fd, path);
      return fd;
    },
    closeSync: (fd: number) => {
      fs.closeSync(fd);
      const path = opened.get(fd);
      opened.delete(fd);
      if (path?.includes('.detent-checkout-') && faults.afterStage) {
        const action = faults.afterStage;
        faults.afterStage = undefined;
        action(path);
      }
      if (path && /registration\.[^.]+\.tmp$/.test(path) && faults.afterRegistrationStage) {
        const action = faults.afterRegistrationStage;
        faults.afterRegistrationStage = undefined;
        action();
      }
    },
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      const bytes = fs.readFileSync(...args);
      const path = String(args[0]);
      if (path.includes('.detent-checkout-') && faults.afterStageRead) {
        const action = faults.afterStageRead;
        faults.afterStageRead = undefined;
        action(path);
      }
      return bytes;
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      fs.renameSync(...args);
      if (String(args[0]).includes('.detent-checkout-') && faults.afterRename) faults.afterRename(String(args[1]));
    },
  };
});
afterEach(() => {
  faults.afterStage = undefined;
  faults.afterStageRead = undefined;
  faults.afterRename = undefined;
  faults.afterRegistrationStage = undefined;
});

const hash = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');
const gitignore = '.gitignore';
const codexConfig = '.codex/config.toml';
const ignoreBefore = '# foreign ignore\r\n';
const ignoreAfter = ignoreBefore + '.detent-tmp\n# managed ignore fixture\n';
const tomlBefore = '# foreign TOML\r\nmodel = "inert"\r\n';
const tomlAfter = tomlBefore + '\n# managed TOML fixture\n';
const generation = '00000000-0000-4000-8000-000000000001';
const nextGeneration = '00000000-0000-4000-8000-000000000002';
const consent = { source: 'interactive-user', operatorAssumption: ':workspace' } as const;
// Windows TerminateProcess (used by Node's SIGKILL) reports an exit code,
// while POSIX reports the signal. Keep the exact outcomes visible.
const killedChild = process.platform === 'win32'
  ? { status: 1, signal: null, stdout: '', stderr: '' }
  : { status: null, signal: 'SIGKILL', stdout: '', stderr: '' };

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-checkout-journal-')));
  const root = join(base, 'checkout');
  const dataRoot = join(base, 'data');
  const gitCommonDir = join(root, '.git');
  mkdirSync(root); mkdirSync(dataRoot); mkdirSync(gitCommonDir); mkdirSync(join(root, '.codex'));
  const gitExecutable = join(base, 'owned-inert-git.exe');
  const reviewer = join(base, 'owned-inert-reviewer.exe');
  const nodeExecutable = join(base, 'owned-inert-node.exe');
  writeFileSync(gitExecutable, 'inert'); writeFileSync(reviewer, 'inert'); writeFileSync(nodeExecutable, 'inert');
  const { dev, ino } = lstatSync(gitCommonDir, { bigint: true });
  const binding: ProjectBinding = { mainRoot: root, gitCommonDir, gitCommonIdentity: { dev: String(dev), ino: String(ino) }, gitExecutable };
  const capability = { version: '1.2.3', digest: 'a'.repeat(64), reviewers: [{ provider: 'anthropic' as const, id: 'claude' as const, executable: reviewer, model: 'claude-haiku-5-5' as const }] };
  const scope: Scope = { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable };
  const ignore = join(root, gitignore);
  const config = join(root, codexConfig);
  writeFileSync(ignore, ignoreBefore); writeFileSync(config, tomlBefore);
  const edits: CheckoutEdit[] = [
    { subject: 'gitignore', path: gitignore, beforeHash: hash(ignoreBefore), after: Buffer.from(ignoreAfter) },
    { subject: 'codexConfig', path: codexConfig, beforeHash: hash(tomlBefore), after: Buffer.from(tomlAfter) },
  ];
  const path = projectRegistrationPath(dataRoot, binding);
  const owner = join(dataRoot, 'locks', 'projects', basename(dirname(path)), 'owner.json');
  return { base, root, dataRoot, binding, capability, scope, edits, ignore, config, path, owner };
}
type Fixture = ReturnType<typeof fixture>;

function request(edits: readonly CheckoutEdit[], selectedGeneration = generation): CheckoutIntentInput {
  return {
    generation: selectedGeneration, ownedBlockHashes: { agents: null, claude: null,
      configIgnore: edits.some(edit => edit.path === gitignore) ? hash('# managed ignore fixture\n') : null, codexConfig: hash('# managed TOML fixture\n') },
    steps: edits.map(({ subject, path, beforeHash, after }) => ({ subject, path, beforeHash, afterHash: after === null ? null : hash(after) })),
  };
}

function prepare(w: ProjectWriter, f: Fixture, expected: number | null = null, edits = f.edits, selectedGeneration = generation) {
  return w.prepare(expected, f.root, f.capability, f.scope, consent, request(edits, selectedGeneration));
}

function run<T>(f: Fixture, action: (writer: ProjectWriter) => T | Promise<T>) {
  return withProjectWriter(f.dataRoot, f.binding, action);
}

const file = (path: string) => readFileSync(path, 'utf8');
function localVerification(target: LocalCheckoutTarget): LocalCheckoutVerification {
  return { kind: 'local-file', root: target.root, transactionId: target.transactionId, configHash: target.configHash };
}

test('rejects a retired checkout intent before delivery or config publication', async () => {
  const f = fixture();
  const retiredScope: Scope = { ...f.scope, setupPolicy: 'standard-contract-v2' };
  const { version, digest } = f.capability;
  const projectId = projectIdFor(f.binding);
  const scopeHash = scopeHashFor(f.binding, f.capability, retiredScope);
  const input = request(f.edits);
  const pending = {
    root: f.root, pin: { version, digest, generation, nodeExecutable: retiredScope.nodeExecutable }, scopeHash,
    startedRevision: 1, revokedAt: null, previousPin: null, previousReceiptHash: null,
    steps: input.steps, ownedBlockHashes: input.ownedBlockHashes, approval: consent,
  };
  const record: ProtectedRecord = {
    ...f.binding, projectId, schemaVersion: 2, revision: 1, enabled: true, capabilities: [f.capability],
    worktrees: [{ root: f.root, configPath: f.config, version, digest, state: 'pending' }],
    scopes: [{ version, digest, ...retiredScope, scopeHash, ...consent }],
    cleanupPending: [], revokedAt: null, checkoutReceipts: [], checkoutCleanup: [],
    checkoutIntent: { ...pending, id: checkoutTransactionId(projectId, pending), completed: 0 },
  };
  mkdirSync(join(f.dataRoot, 'projects'));
  mkdirSync(dirname(f.path));
  const before = Buffer.from(JSON.stringify(record));
  writeFileSync(f.path, before);
  const effects: string[] = [];
  faults.afterStage = () => { effects.push('staged'); };
  faults.afterRename = () => { effects.push('renamed'); };
  const verify = (target: LocalCheckoutTarget) => { effects.push('verified'); return localVerification(target); };
  await expect.soft(run(f, w => applyCheckoutJournal(w, 1, f.root, f.edits, verify))).rejects.toThrow(/setup policy/i);
  expect(file(f.ignore)).toBe(ignoreBefore);
  expect(file(f.config)).toBe(tomlBefore);
  expect(readFileSync(f.path)).toEqual(before);
  expect(effects).toEqual([]);
});

test('checks the real Git index and effective ignore after prerequisites, before native publication, and on recovery', async () => {
  const f = fixture();
  const gitOptions = { cwd: f.root, windowsHide: true, env: gitEnvironment() };
  execFileSync('git', ['init', '-q'], gitOptions);
  execFileSync('git', ['add', '-f', '.codex/config.toml'], gitOptions);
  const ignored = ignoreBefore + '/.codex/config.toml\n';
  const edits = [{ ...f.edits[0]!, after: Buffer.from(ignored) }, f.edits[1]!];
  const check = async (target: LocalCheckoutTarget) => {
    await Promise.resolve();
    expect(file(f.ignore)).toBe(ignored);
    expect(file(f.config)).toBe(tomlBefore);
    const indexed = spawnSync('git', ['ls-files', '--error-unmatch', '--', '.codex/config.toml'], gitOptions);
    const effective = spawnSync('git', ['check-ignore', '--no-index', '--quiet', '--', '.codex/config.toml'], gitOptions);
    if (indexed.status !== 1 || effective.status !== 0) throw new Error('local config prerequisites were not verified');
    return localVerification(target);
  };
  await expect(run(f, w => {
    prepare(w, f, null, edits);
    return applyCheckoutJournal(w, 1, f.root, edits, check);
  })).rejects.toThrow(/local config prerequisites were not verified/i);
  expect(file(f.config)).toBe(tomlBefore);
  expect(JSON.parse(file(f.path))).toMatchObject({ revision: 2, checkoutIntent: { completed: 1 }, checkoutReceipts: [] });
  execFileSync('git', ['rm', '-q', '--cached', '--', '.codex/config.toml'], gitOptions);
  await expect(run(f, w => applyCheckoutJournal(w, 2, f.root, edits, check))).resolves.toMatchObject({ value: { revision: 3, checkoutIntent: { completed: 2 } } });
  expect(file(f.ignore)).toBe(ignored);
  expect(file(f.config)).toBe(tomlAfter);
});

test('retains physical checkout identity across the asynchronous pre-native check', async () => {
  const f = fixture();
  const moved = join(f.root, 'retained-pre-native-codex');
  await expect(run(f, w => {
    prepare(w, f);
    return applyCheckoutJournal(w, 1, f.root, f.edits, async target => {
      await Promise.resolve();
      renameSync(dirname(f.config), moved);
      mkdirSync(dirname(f.config));
      writeFileSync(f.config, tomlBefore);
      return localVerification(target);
    });
  })).rejects.toThrow(/checkout ancestor changed/i);
  expect(file(f.ignore)).toBe(ignoreAfter);
  expect(file(f.config)).toBe(tomlBefore);
  expect(file(join(moved, 'config.toml'))).toBe(tomlBefore);
  expect(JSON.parse(file(f.path))).toMatchObject({ revision: 2, checkoutIntent: { completed: 1 }, checkoutReceipts: [] });
});

test.each(['false', 'reject', 'file', 'registration', 'lease'] as const)('stops native publication for pre-native async %s', async failure => {
  const f = fixture();
  let expectedRegistration: string | undefined;
  await expect(run(f, w => {
    prepare(w, f);
    return applyCheckoutJournal(w, 1, f.root, f.edits, async target => {
      await Promise.resolve();
      if (failure === 'reject') throw new Error('effective check failed');
      if (failure === 'file') writeFileSync(f.ignore, '# foreign prerequisite edit\r\n');
      if (failure === 'registration') {
        expectedRegistration = file(f.path) + '\n';
        writeFileSync(f.path, expectedRegistration);
      }
      if (failure === 'lease') writeFileSync(f.owner, JSON.stringify({ pid: process.pid, token: randomUUID(), state: 'held' }));
      return failure === 'false' ? false as never : localVerification(target);
    });
  })).rejects.toThrow(/local checkout verification|effective check failed|bytes or identity|registration bytes|ownership changed/i);
  expect(file(f.config)).toBe(tomlBefore);
  expect(file(f.ignore)).toBe(failure === 'file' ? '# foreign prerequisite edit\r\n' : ignoreAfter);
  expect(JSON.parse(file(f.path))).toMatchObject({ revision: 2, checkoutIntent: { completed: 1 }, checkoutReceipts: [] });
  if (expectedRegistration) expect(file(f.path)).toBe(expectedRegistration);
});

test('requires an explicit pre-native check and preserves the async return contract on completed recovery', async () => {
  const f = fixture();
  await run(f, async w => {
    prepare(w, f);
    // @ts-expect-error The pre-native check is a mandatory internal obligation.
    expect(() => applyCheckoutJournal(w, 1, f.root, f.edits)).toThrow(/callback is required/i);
    expect(file(f.ignore)).toBe(ignoreBefore);
    expect(file(f.config)).toBe(tomlBefore);
    expect(() => applyCheckoutJournal(w, 1, f.root, f.edits, _target => false as never)).toThrow(/local checkout verification/i);
    expect(file(f.config)).toBe(tomlBefore);
    expect(w.read()).toMatchObject({ revision: 2, checkoutIntent: { completed: 1 } });
    const completed = applyCheckoutJournal(w, 2, f.root, f.edits, target => localVerification(target));
    const configIdentity = lstatSync(f.config, { bigint: true }).ino;
    const reopened = applyCheckoutJournal(w, 3, f.root, f.edits, async target => localVerification(target));
    expect(reopened).toBeInstanceOf(Promise);
    expect(await reopened).toEqual(completed);
    expect(lstatSync(f.config, { bigint: true }).ino).toBe(configIdentity);
  });
});

test('passes frozen before/after targets for the same transaction and persists local provenance', async () => {
  const f = fixture();
  await run(f, async w => {
    const pending = prepare(w, f);
    const targets: LocalCheckoutTarget[] = [];
    const written = applyCheckoutJournal(w, pending.revision, f.root, f.edits, target => {
      targets.push(target);
      expect(Object.isFrozen(target)).toBe(true);
      expect(Reflect.set(target, 'configHash', '0'.repeat(64))).toBe(false);
      return localVerification(target);
    });
    const active = await verifyAndActivateCheckoutJournal(w, written.revision, f.root, f.edits, async target => {
      await Promise.resolve();
      targets.push(target);
      expect(Object.isFrozen(target)).toBe(true);
      return localVerification(target);
    });
    expect(targets).toEqual([
      { phase: 'before-config', root: f.root, transactionId: pending.checkoutIntent!.id, configHash: hash(tomlBefore) },
      { phase: 'after-config', root: f.root, transactionId: pending.checkoutIntent!.id, configHash: hash(tomlAfter) },
    ]);
    expect(active.checkoutReceipts).toMatchObject([{ transactionId: pending.checkoutIntent!.id, verificationKind: 'local-file' }]);
  });
});

test.each([
  ['Boolean', (_target: LocalCheckoutTarget) => true as never],
  ['native kind', (target: LocalCheckoutTarget) => ({ ...localVerification(target), kind: 'native-config' }) as never],
  ['wrong root', (target: LocalCheckoutTarget) => ({ ...localVerification(target), root: `${target.root}-other` })],
  ['wrong transaction', (target: LocalCheckoutTarget) => ({ ...localVerification(target), transactionId: 'f'.repeat(64) })],
  ['wrong config hash', (target: LocalCheckoutTarget) => ({ ...localVerification(target), configHash: 'f'.repeat(64) })],
] as const)('rejects %s local proof before publication and after publication', async (_label, change) => {
  const before = fixture();
  await expect(run(before, w => {
    prepare(w, before);
    return applyCheckoutJournal(w, 1, before.root, before.edits, target => change(target) as never);
  })).rejects.toThrow(/local checkout verification/i);
  expect(file(before.config)).toBe(tomlBefore);
  expect(JSON.parse(file(before.path))).toMatchObject({ revision: 2, worktrees: [{ state: 'pending' }], checkoutReceipts: [], checkoutIntent: { completed: 1 } });

  const after = fixture();
  await expect(run(after, async w => {
    prepare(w, after);
    const written = applyCheckoutJournal(w, 1, after.root, after.edits, target => localVerification(target));
    return verifyAndActivateCheckoutJournal(w, written.revision, after.root, after.edits, async target => change(target) as never);
  })).rejects.toThrow(/local checkout verification/i);
  expect(file(after.config)).toBe(tomlAfter);
  expect(JSON.parse(file(after.path))).toMatchObject({ revision: 3, worktrees: [{ state: 'pending' }], checkoutReceipts: [], checkoutIntent: { completed: 2 } });
});

test('uses the captured current config image for resumed-before, uncheckpointed-write, and completed recovery', async () => {
  const resumed = fixture();
  const configOnly = resumed.edits.slice(1);
  await run(resumed, w => {
    prepare(w, resumed, null, configOnly);
    const observed: LocalCheckoutTarget[] = [];
    const written = applyCheckoutJournal(w, 1, resumed.root, configOnly, target => {
      observed.push(target);
      return localVerification(target);
    });
    expect(observed).toEqual([{ phase: 'before-config', root: resumed.root,
      transactionId: written.checkoutIntent!.id, configHash: hash(tomlBefore) }]);
  });

  const uncheckpointed = fixture();
  const uncheckpointedOnly = uncheckpointed.edits.slice(1);
  await expect(run(uncheckpointed, w => {
    prepare(w, uncheckpointed, null, uncheckpointedOnly);
    faults.afterRename = () => { throw new Error('interrupted after config rename'); };
    return applyCheckoutJournal(w, 1, uncheckpointed.root, uncheckpointedOnly, target => localVerification(target));
  })).rejects.toThrow('interrupted after config rename');
  const uncheckpointedIdentity = lstatSync(uncheckpointed.config, { bigint: true }).ino;
  await expect(run(uncheckpointed, w => applyCheckoutJournal(w, 1, uncheckpointed.root, uncheckpointedOnly, target => {
    expect(target.configHash).toBe(hash(tomlAfter));
    return { ...localVerification(target), configHash: hash(tomlBefore) };
  }))).rejects.toThrow(/local checkout verification/i);
  expect(file(uncheckpointed.config)).toBe(tomlAfter);
  expect(lstatSync(uncheckpointed.config, { bigint: true }).ino).toBe(uncheckpointedIdentity);
  expect(JSON.parse(file(uncheckpointed.path))).toMatchObject({ revision: 1, checkoutIntent: { completed: 0 }, checkoutReceipts: [] });

  await run(uncheckpointed, w => applyCheckoutJournal(w, 1, uncheckpointed.root, uncheckpointedOnly, target => localVerification(target)));
  const completedIdentity = lstatSync(uncheckpointed.config, { bigint: true }).ino;
  await expect(run(uncheckpointed, w => applyCheckoutJournal(w, 2, uncheckpointed.root, uncheckpointedOnly, target => {
    expect(target.configHash).toBe(hash(tomlAfter));
    return { ...localVerification(target), configHash: hash(tomlBefore) };
  }))).rejects.toThrow(/local checkout verification/i);
  expect(file(uncheckpointed.config)).toBe(tomlAfter);
  expect(lstatSync(uncheckpointed.config, { bigint: true }).ino).toBe(completedIdentity);
  expect(JSON.parse(file(uncheckpointed.path))).toMatchObject({ revision: 2, checkoutIntent: { completed: 1 }, checkoutReceipts: [] });
});

test.each(['removed', 'approval-removed'] as const)('plans and verifies fresh restoration from cleaned never-verified archive (%s)', async observed => {
  const f = fixture();
  const paths = { entrypoint: join(f.dataRoot, 'packages', f.capability.version, f.capability.digest, generation, 'dist', 'cli.js'), registration: f.path };
  const planned = planCodexConfig({ mode: 'setup', current: Buffer.from(tomlBefore), pin: { node: f.scope.nodeExecutable, ...paths }, ownedBlockHash: null, namespace: 'absent', tracked: false, history: null });
  if (planned.kind !== 'change' || planned.after === null || planned.ownedBlockHash === null) throw new Error('fixture plan unavailable');
  const original = planned.after;
  const edits: CheckoutEdit[] = [{ ...f.edits[1]!, after: original }];
  const input = request(edits);
  input.ownedBlockHashes.codexConfig = planned.ownedBlockHash;
  await run(f, w => {
    w.prepare(null, f.root, f.capability, f.scope, consent, input);
    applyCheckoutJournal(w, 1, f.root, edits, target => localVerification(target));
    w.revoke(2);
  });
  const cleanedBytes = observed === 'removed' ? tomlBefore : original.toString().replace('approval_mode = "approve"\n', '');
  writeFileSync(f.config, cleanedBytes);
  await run(f, w => w.cleaned(3, f.root));
  const outside = '# comment added after cleanup\r\n';
  writeFileSync(f.config, outside + cleanedBytes);
  await run(f, async w => {
    const archived = w.read()!.checkoutCleanup[0]!;
    expect(w.read()).toMatchObject({ revision: 4, revokedAt: 3, checkoutReceipts: [], checkoutCleanup: [archived], checkoutIntent: null });
    const proposal = planCodexConfigFromArchive({ archive: archived, paths, current: readFileSync(f.config), namespace: observed === 'removed' ? 'absent' : 'detent', tracked: false });
    if (proposal.kind !== 'change' || proposal.after === null) throw new Error('archive proposal unavailable');
    const expected = outside + (observed === 'removed' ? cleanedBytes + '\n' + original.toString().slice(tomlBefore.length + 1) : original.toString());
    expect(proposal.after.toString()).toBe(expected);
    const restoreEdits: CheckoutEdit[] = [{ ...f.edits[1]!, beforeHash: proposal.beforeHash, after: proposal.after }];
    const restoreInput = request(restoreEdits);
    restoreInput.ownedBlockHashes.codexConfig = proposal.ownedBlockHash!;
    expect(() => w.prepare(4, f.root, f.capability, f.scope, undefined, restoreInput)).toThrow(/fresh consent/i);
    w.prepare(4, f.root, f.capability, f.scope, consent, restoreInput);
    applyCheckoutJournal(w, 5, f.root, restoreEdits, target => localVerification(target));
    await expect(verifyAndActivateCheckoutJournal(w, 6, f.root, restoreEdits, async _target => false as never)).rejects.toThrow(/local checkout verification/i);
    expect(w.read()).toMatchObject({ revision: 6, revokedAt: 3, checkoutReceipts: [], checkoutCleanup: [archived], checkoutIntent: { completed: 1 } });
    const active = await verifyAndActivateCheckoutJournal(w, 6, f.root, restoreEdits, async target => localVerification(target));
    expect(active).toMatchObject({ revision: 7, revokedAt: 3, checkoutCleanup: [], checkoutIntent: null, checkoutReceipts: [{ approval: consent, revokedAt: 3 }] });
    expect(file(f.config)).toBe(expected);
  });
});

test('refuses a different pin before repeated cancellation can replace archived block proof', async () => {
  const f = fixture();
  const paths = { entrypoint: join(f.dataRoot, 'packages', f.capability.version, f.capability.digest, generation, 'dist', 'cli.js'), registration: f.path };
  const planned = planCodexConfig({ mode: 'setup', current: Buffer.from(tomlBefore), pin: { node: f.scope.nodeExecutable, ...paths }, ownedBlockHash: null, namespace: 'absent', tracked: false, history: null });
  if (planned.kind !== 'change' || planned.after === null || planned.ownedBlockHash === null) throw new Error('fixture plan unavailable');
  const original = planned.after.toString();
  const edits: CheckoutEdit[] = [{ ...f.edits[1]!, after: planned.after }];
  const input = request(edits);
  input.ownedBlockHashes.codexConfig = planned.ownedBlockHash;
  await run(f, w => {
    w.prepare(null, f.root, f.capability, f.scope, consent, input);
    applyCheckoutJournal(w, 1, f.root, edits, target => localVerification(target));
    w.revoke(2);
  });
  const cleaned = original.replace('approval_mode = "approve"\n', '');
  writeFileSync(f.config, cleaned);
  await run(f, w => w.cleaned(3, f.root));
  const archive = JSON.parse(file(f.path)).checkoutCleanup[0];
  await run(f, w => {
    const before = file(f.path);
    const other = { ...f.capability, version: '2.0.0', digest: 'b'.repeat(64) };
    expect(() => w.prepare(4, f.root, other, f.scope, consent, request(edits, nextGeneration))).toThrow(/archived.*baseline/i);
    expect(() => w.prepare(4, f.root, f.capability, f.scope, consent, { ...input, generation: nextGeneration })).toThrow(/archived.*baseline/i);
    expect(() => w.prepare(4, f.root, f.capability, { ...f.scope, nodeExecutable: join(f.base, 'different-node.exe') }, consent, input)).toThrow(/archived.*baseline/i);
    expect(() => w.prepare(4, f.root, f.capability, f.scope, consent, { ...input, ownedBlockHashes: { ...input.ownedBlockHashes, codexConfig: 'e'.repeat(64) } })).toThrow(/archived.*baseline/i);
    expect(file(f.path)).toBe(before);
    const proposal = planCodexConfigFromArchive({ archive: w.read()!.checkoutCleanup[0]!, paths, current: readFileSync(f.config), namespace: 'detent', tracked: false });
    if (proposal.kind !== 'change' || proposal.after === null) throw new Error('archive proposal unavailable');
    const retry = [{ ...edits[0]!, beforeHash: proposal.beforeHash, after: proposal.after }];
    const retryInput = { ...request(retry), ownedBlockHashes: input.ownedBlockHashes };
    w.prepare(4, f.root, f.capability, f.scope, consent, retryInput);
    const tampered = w.read()!;
    tampered.checkoutIntent!.pin.generation = nextGeneration;
    expect(() => parseProtectedRecord(tampered)).toThrow(/archived.*baseline/i);
    w.revoke(5); // Second cancellation occurs before the native step.
  });
  const outside = '# later outside comment\r\n';
  writeFileSync(f.config, outside + cleaned);
  const canceled = JSON.parse(file(f.path));
  expect(canceled.checkoutCleanup[0]).toMatchObject({ cutoff: 6, pin: archive.pin, ownedBlockHash: archive.ownedBlockHash });
  expect(canceled.checkoutReceipts).toEqual([]);
  await run(f, w => {
    const stillOwned = planCodexConfigFromArchive({ archive: w.read()!.checkoutCleanup[0]!, paths, current: readFileSync(f.config), namespace: 'detent', tracked: false });
    expect(stillOwned).toMatchObject({ kind: 'change', after: Buffer.from(outside + original), ownedBlockHash: archive.ownedBlockHash });
  });
  expect(file(f.config)).toBe(outside + cleaned);
});

async function installFirst(f: Fixture) {
  await expect(run(f, async w => {
    prepare(w, f);
    applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
    return verifyAndActivateCheckoutJournal(w, 3, f.root, f.edits, async target => localVerification(target));
  })).resolves.toMatchObject({ status: 'ok', value: { revision: 4 } });
}

async function applyUntilRename(f: Fixture, expected: number, edits: readonly CheckoutEdit[]) {
  faults.afterRename = () => { throw new Error('interrupted before TOML checkpoint'); };
  await expect(run(f, w => applyCheckoutJournal(w, expected, f.root, edits, target => localVerification(target)))).rejects.toThrow('interrupted before TOML checkpoint');
}

async function applyUntilCheckpoint(f: Fixture, expected: number, edits: readonly CheckoutEdit[]) {
  await expect(run(f, w => applyCheckoutJournal(w, expected, f.root, edits, target => localVerification(target)))).resolves.toMatchObject({ status: 'ok', value: { revision: expected + 1 } });
}

describe('checkout journal', () => {
  test('publishes pending intent before checkout writes and resumes old bytes under a later lease', async () => {
    const f = fixture();
    await expect(run(f, w => {
      expect(prepare(w, f)).toMatchObject({ revision: 1, worktrees: [{ root: f.root, state: 'pending' }], checkoutReceipts: [], checkoutIntent: { root: f.root, completed: 0 } });
      throw new Error('interrupted after intent');
    })).rejects.toThrow('interrupted after intent');
    expect(file(f.ignore)).toBe(ignoreBefore);
    expect(file(f.config)).toBe(tomlBefore);
    expect(file(f.path)).not.toContain('foreign TOML');
    await expect(run(f, w => applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target)))).resolves.toMatchObject({
      status: 'ok', value: { revision: 3, worktrees: [{ root: f.root, state: 'pending' }], checkoutIntent: { completed: 2 } },
    });
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(tomlAfter);
  });

  test('recovers after staging fails while the exact original destinations remain', async () => {
    const f = fixture();
    await expect(run(f, w => {
      prepare(w, f);
      faults.afterStage = () => { throw new Error('interrupted after stage'); };
      return applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
    })).rejects.toThrow('interrupted after stage');
    expect(file(f.ignore)).toBe(ignoreBefore);
    expect(file(f.config)).toBe(tomlBefore);
    expect(readdirSync(f.root).sort()).toEqual(['.codex', '.git', '.gitignore']);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, checkoutIntent: { completed: 0 } });
    await expect(run(f, w => applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target)))).resolves.toMatchObject({ value: { revision: 3, checkoutIntent: { completed: 2 } } });
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(tomlAfter);
  });

  test('accounts for an already-renamed destination without replacing its inode a second time', async () => {
    const f = fixture();
    await expect(run(f, w => {
      prepare(w, f);
      faults.afterRename = () => { throw new Error('interrupted after rename'); };
      return applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
    })).rejects.toThrow('interrupted after rename');
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(tomlBefore);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, checkoutIntent: { completed: 0 } });
    const inode = lstatSync(f.ignore, { bigint: true }).ino;
    faults.afterRename = path => expect(path).toBe(f.config);
    await expect(run(f, w => applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target)))).resolves.toMatchObject({ value: { revision: 3, checkoutIntent: { completed: 2 } } });
    expect(lstatSync(f.ignore, { bigint: true }).ino).toBe(inode);
    expect(file(f.config)).toBe(tomlAfter);
  });

  test('leaves third bytes intact and performs no earlier or later rename', async () => {
    const f = fixture();
    await run(f, w => prepare(w, f));
    writeFileSync(f.config, '# foreign third bytes\r\n');
    await expect(run(f, w => applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target)))).rejects.toThrow(/checkout.*bytes/i);
    expect(file(f.ignore)).toBe(ignoreBefore);
    expect(file(f.config)).toBe('# foreign third bytes\r\n');
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, checkoutReceipts: [], checkoutIntent: { completed: 0 } });
  });

  test('keeps the previous receipt after native bytes are written until successful verification after restart', async () => {
    const f = fixture();
    await run(f, async w => {
      prepare(w, f);
      applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
      await verifyAndActivateCheckoutJournal(w, 3, f.root, f.edits, async target => localVerification(target));
    });
    const original = JSON.parse(file(f.path)).checkoutReceipts;
    const restored = tomlAfter + '# explicit restoration fixture\n';
    const edits: CheckoutEdit[] = [
      { ...f.edits[0]!, beforeHash: hash(ignoreAfter) },
      { ...f.edits[1]!, beforeHash: hash(tomlAfter), after: Buffer.from(restored) },
    ];
    await expect(run(f, async w => {
      expect(prepare(w, f, 4, edits, nextGeneration)).toMatchObject({ revision: 5, checkoutReceipts: original, worktrees: [{ state: 'pending' }] });
      applyCheckoutJournal(w, 5, f.root, edits, target => localVerification(target));
      return verifyAndActivateCheckoutJournal(w, 7, f.root, edits, async () => { throw new Error('interrupted after native write'); });
    })).rejects.toThrow('interrupted after native write');
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(restored);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 7, worktrees: [{ state: 'pending' }], checkoutReceipts: original, checkoutIntent: { completed: 2 } });
    await expect(run(f, w => verifyAndActivateCheckoutJournal(w, 7, f.root, edits, async target => localVerification(target)))).resolves.toMatchObject({
      value: { revision: 8, worktrees: [{ state: 'active' }], checkoutReceipts: [{ pin: { generation: nextGeneration }, verifiedRevision: 8 }], checkoutIntent: null },
    });
  });

  test('rejects any planned deletion before changing an earlier step', async () => {
    const f = fixture();
    const edits = [f.edits[0]!, { subject: 'manifest', path: '.detent/manifest.json', beforeHash: hash('existing'), after: null } as const, f.edits[1]!];
    await expect(run(f, w => prepare(w, f, null, edits))).rejects.toThrow(/delete|deletion/i);
    expect(file(f.ignore)).toBe(ignoreBefore);
    expect(file(f.config)).toBe(tomlBefore);
    expect(existsSync(f.path)).toBe(false);
  });

  test('checkpoints an absent no-write edit without creating its directory', async () => {
    const f = fixture();
    const edits = [f.edits[0]!, { subject: 'manifest', path: '.detent/manifest.json', beforeHash: null, after: null } as const, f.edits[1]!];
    await expect(run(f, w => {
      prepare(w, f, null, edits);
      return applyCheckoutJournal(w, 1, f.root, edits, target => localVerification(target));
    })).resolves.toMatchObject({ value: { revision: 4, checkoutIntent: { completed: 3 } } });
    expect(existsSync(join(f.root, '.detent'))).toBe(false);
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(tomlAfter);
  });

  test('stops before native rename when the staged file changes during its first read', async () => {
    const f = fixture();
    let staged!: string;
    await expect(run(f, w => {
      prepare(w, f);
      faults.afterStageRead = path => { staged = path; writeFileSync(path, 'foreign staged replacement bytes'); };
      return applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
    })).rejects.toThrow(/staged checkout file changed/i);
    expect(file(staged)).toBe('foreign staged replacement bytes');
    expect(file(f.ignore)).toBe(ignoreBefore);
    expect(file(f.config)).toBe(tomlBefore);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, checkoutReceipts: [], checkoutIntent: { completed: 0 } });
  });

  test('checks destination bytes again after reading the stage', async () => {
    const f = fixture();
    await expect(run(f, w => {
      prepare(w, f);
      faults.afterStageRead = () => writeFileSync(f.ignore, '# foreign edit during staged read\r\n');
      return applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
    })).rejects.toThrow(/checkout bytes or identity changed/i);
    expect(file(f.ignore)).toBe('# foreign edit during staged read\r\n');
    expect(file(f.config)).toBe(tomlBefore);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, worktrees: [{ state: 'pending' }], checkoutIntent: { completed: 0 } });
  });

  test('leaves TOML unchanged when an earlier checkpointed ignore file changes during its stage', async () => {
    const f = fixture();
    await installFirst(f);
    const previous = JSON.parse(file(f.path)).checkoutReceipts;
    const foreign = '# independent ignore edit\r\n';
    const edits = [
      { ...f.edits[0]!, beforeHash: hash(ignoreAfter) },
      { ...f.edits[1]!, beforeHash: hash(tomlAfter), after: Buffer.from(tomlAfter + '# proposed config') },
    ];
    await expect(run(f, w => {
      prepare(w, f, 4, edits, nextGeneration);
      faults.afterStage = () => writeFileSync(f.ignore, foreign);
      return applyCheckoutJournal(w, 5, f.root, edits, target => localVerification(target));
    })).rejects.toThrow(/checkout bytes or identity changed: .gitignore/i);
    expect(file(f.ignore)).toBe(foreign);
    expect(file(f.config)).toBe(tomlAfter);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 6, checkoutReceipts: previous, checkoutIntent: { completed: 1 } });
  });

  test('keeps an earlier destination unchanged when a later file changes during staging', async () => {
    const f = fixture();
    const foreign = '# independent config edit\r\n';
    await expect(run(f, w => {
      prepare(w, f);
      faults.afterStage = () => writeFileSync(f.config, foreign);
      return applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
    })).rejects.toThrow(/checkout bytes or identity changed: .codex\/config.toml/i);
    expect(file(f.ignore)).toBe(ignoreBefore);
    expect(file(f.config)).toBe(foreign);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, checkoutIntent: { completed: 0 } });
  });

  test('does not publish a checkpoint after another edit changes during registration staging', async () => {
    const f = fixture();
    const foreign = '# independent config edit during checkpoint\r\n';
    await expect(run(f, w => {
      prepare(w, f);
      faults.afterRegistrationStage = () => writeFileSync(f.config, foreign);
      return applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
    })).rejects.toThrow(/checkout bytes or identity changed: .codex\/config.toml/i);
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(foreign);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, checkoutReceipts: [], checkoutIntent: { completed: 0 } });
  });

  test('refuses physical ancestor replacement with the same path and destination bytes', async () => {
    const f = fixture();
    const configOnly = f.edits.slice(1);
    const moved = join(f.root, 'retained-original-codex');
    let abandonedName!: string;
    await expect(run(f, w => {
      prepare(w, f, null, configOnly);
      faults.afterStage = path => {
        abandonedName = basename(path);
        renameSync(dirname(f.config), moved);
        mkdirSync(dirname(f.config));
        writeFileSync(f.config, tomlBefore);
        writeFileSync(join(dirname(f.config), abandonedName), 'foreign lookalike temp');
      };
      return applyCheckoutJournal(w, 1, f.root, configOnly, target => localVerification(target));
    })).rejects.toThrow(/checkout ancestor changed/i);
    expect(file(f.config)).toBe(tomlBefore);
    expect(file(join(moved, 'config.toml'))).toBe(tomlBefore);
    expect(file(join(moved, abandonedName))).toBe(tomlAfter);
    expect(file(join(dirname(f.config), abandonedName))).toBe('foreign lookalike temp');
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, checkoutReceipts: [], checkoutIntent: { completed: 0 } });
  });

  test('refuses shadow registration bytes at the same revision after staging', async () => {
    const f = fixture();
    let foreign!: string;
    await expect(run(f, w => {
      prepare(w, f);
      faults.afterStage = () => { foreign = file(f.path) + '\n'; writeFileSync(f.path, foreign); };
      return applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
    })).rejects.toThrow(/registration bytes changed/i);
    expect(file(f.path)).toBe(foreign);
    expect(file(f.ignore)).toBe(ignoreBefore);
    expect(file(f.config)).toBe(tomlBefore);
    expect(JSON.parse(foreign)).toMatchObject({ revision: 1, checkoutReceipts: [], checkoutIntent: { completed: 0 } });
  });

  test('stops before rename and leaves the replacement lock owner intact', async () => {
    const f = fixture();
    let foreign!: string;
    await expect(run(f, w => {
      prepare(w, f);
      faults.afterStage = () => {
        foreign = JSON.stringify({ pid: process.pid, token: randomUUID(), state: 'held' });
        writeFileSync(f.owner, foreign);
      };
      expect(() => applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target))).toThrow(/ownership changed/i);
    })).rejects.toThrow(/ownership changed/i);
    expect(file(f.owner)).toBe(foreign);
    expect(file(f.ignore)).toBe(ignoreBefore);
    expect(file(f.config)).toBe(tomlBefore);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, checkoutReceipts: [], checkoutIntent: { completed: 0 } });
  });

  test('rejects an out-of-order checkpoint and refuses activation without matching verification', async () => {
    const f = fixture();
    await run(f, w => {
      const pending = prepare(w, f);
      expect(() => w.checkpoint(1, f.root, 2)).toThrow(/next step/i);
      expect(() => w.checkpoint(1, f.base, 1)).toThrow(/current intent/i);
      expect(() => w.activate(1, f.root, { kind: 'local-file', transactionId: pending.checkoutIntent!.id, assertCheckoutCurrent() {} })).toThrow(/complete verified/i);
      applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
      expect(() => w.activate(3, f.root)).toThrow(/complete verified/i);
      expect(() => w.activate(3, f.root, { kind: 'local-file', transactionId: 'f'.repeat(64), assertCheckoutCurrent() {} })).toThrow(/complete verified/i);
    });
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(tomlAfter);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 3, worktrees: [{ state: 'pending' }], checkoutReceipts: [], checkoutIntent: { completed: 2 } });
  });

  test('changes during a fresh verification await preserve the previous receipt and block activation', async () => {
    const f = fixture();
    const before = await run(f, async w => {
      prepare(w, f);
      applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
      return verifyAndActivateCheckoutJournal(w, 3, f.root, f.edits, async target => localVerification(target));
    });
    expect(before.status).toBe('ok');
    const receipt = JSON.parse(file(f.path)).checkoutReceipts;
    const edits = [
      { ...f.edits[0]!, beforeHash: hash(ignoreAfter) },
      { ...f.edits[1]!, beforeHash: hash(tomlAfter) },
    ];
    await expect(run(f, w => {
      prepare(w, f, 4, edits, nextGeneration);
      applyCheckoutJournal(w, 5, f.root, edits, target => localVerification(target));
      return verifyAndActivateCheckoutJournal(w, 7, f.root, edits, async target => {
        await Promise.resolve();
        writeFileSync(f.config, '# independent edit after native read\r\n');
        return localVerification(target);
      });
    })).rejects.toThrow(/checkout bytes or identity changed/i);
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe('# independent edit after native read\r\n');
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 7, worktrees: [{ state: 'pending' }], checkoutReceipts: receipt, checkoutIntent: { completed: 2 } });
  });

  test('guards native bytes again after the activation registration is staged', async () => {
    const f = fixture();
    const foreign = '# native destination changed before registration rename\r\n';
    await expect(run(f, w => {
      prepare(w, f);
      applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
      faults.afterRegistrationStage = () => writeFileSync(f.config, foreign);
      return verifyAndActivateCheckoutJournal(w, 3, f.root, f.edits, async target => localVerification(target));
    })).rejects.toThrow(/checkout bytes or identity changed/i);
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(foreign);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 3, worktrees: [{ state: 'pending' }], checkoutReceipts: [], checkoutIntent: { completed: 2 } });
    expect(readdirSync(dirname(f.path))).toEqual(['registration.json']);
  });

  test('rejects native verification after the same lease observes a new revocation revision', async () => {
    const f = fixture();
    await expect(run(f, w => {
      prepare(w, f);
      applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
      return verifyAndActivateCheckoutJournal(w, 3, f.root, f.edits, async target => {
        await Promise.resolve();
        w.revoke(3);
        return localVerification(target);
      });
    })).rejects.toThrow(/expected revision/i);
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(tomlAfter);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 4, enabled: false, revokedAt: 4,
      worktrees: [{ state: 'pending' }], checkoutReceipts: [], checkoutIntent: null });
  });

  test.each([
    ['rename before checkpoint', applyUntilRename, 1, 2],
    ['checkpoint before activation', applyUntilCheckpoint, 2, 3],
  ] as const)('archives first-install ownership at revoke after %s', async (_description, apply, revokedFrom, cutoff) => {
    const f = fixture();
    const edits = f.edits.slice(1);
    const pending = await run(f, w => prepare(w, f, null, edits));
    expect(pending.status).toBe('ok');
    const started = JSON.parse(file(f.path)).checkoutIntent;
    await apply(f, 1, edits);
    await expect(run(f, w => w.revoke(revokedFrom))).resolves.toMatchObject({ value: {
      revision: cutoff, revokedAt: cutoff, cleanupPending: [f.root], checkoutReceipts: [], checkoutIntent: null,
      checkoutCleanup: [{ root: f.root, cutoff, transactionId: started.id, previousReceiptHash: null,
        beforeHash: hash(tomlBefore), afterHash: hash(tomlAfter), ownedBlockHash: hash('# managed TOML fixture\n'),
        pin: { version: '1.2.3', digest: 'a'.repeat(64), generation, nodeExecutable: f.scope.nodeExecutable } }],
    } });
    expect(file(f.config)).toBe(tomlAfter);
  });

  test.each([
    ['rename before checkpoint', applyUntilRename, 5, 6],
    ['checkpoint before activation', applyUntilCheckpoint, 6, 7],
  ] as const)('archives changed-pin ownership at revoke after %s', async (_description, apply, revokedFrom, cutoff) => {
    const f = fixture();
    await installFirst(f);
    const previous = JSON.parse(file(f.path)).checkoutReceipts;
    const newBlock = '# managed TOML at new pin\n';
    const proposed = tomlBefore + '\n' + newBlock;
    const edits = [{ ...f.edits[1]!, beforeHash: hash(tomlAfter), after: Buffer.from(proposed) }];
    const changed = { ...f.capability, version: '2.0.0', digest: 'b'.repeat(64) };
    const intent = request(edits, nextGeneration);
    intent.ownedBlockHashes.codexConfig = hash(newBlock);
    await run(f, w => w.prepare(4, f.root, changed, f.scope, consent, intent));
    const started = JSON.parse(file(f.path)).checkoutIntent;
    await apply(f, 5, edits);
    await expect(run(f, w => w.revoke(revokedFrom))).resolves.toMatchObject({ value: {
      revision: cutoff, revokedAt: cutoff, cleanupPending: [f.root], checkoutReceipts: previous, checkoutIntent: null,
      checkoutCleanup: [{ root: f.root, cutoff, transactionId: started.id, previousReceiptHash: hash(JSON.stringify(previous[0])),
        beforeHash: hash(tomlAfter), afterHash: hash(proposed), ownedBlockHash: hash(newBlock),
        pin: { version: '2.0.0', digest: 'b'.repeat(64), generation: nextGeneration, nodeExecutable: f.scope.nodeExecutable } }],
    } });
    expect(file(f.config)).toBe(proposed);
  });

  test('reconstructs a fully removed block using the verified Node path retained across revoke and reselection', async () => {
    const f = fixture();
    const entrypoint = (version: string, digest: string, selectedGeneration: string) => join(f.dataRoot, 'packages', version, digest, selectedGeneration, 'dist', 'cli.js');
    const oldPin = { node: f.scope.nodeExecutable, entrypoint: entrypoint('1.2.3', 'a'.repeat(64), generation), registration: f.path };
    const desired = planCodexConfig({ mode: 'setup', current: Buffer.from(tomlBefore), pin: oldPin, ownedBlockHash: null, namespace: 'absent', tracked: false, history: null });
    expect(desired.kind).toBe('change');
    const { after, ownedBlockHash } = desired as { after: Buffer; ownedBlockHash: string };
    const edits = [{ ...f.edits[1]!, after }];
    const planned = request(edits);
    planned.ownedBlockHashes.codexConfig = ownedBlockHash;
    await run(f, async w => {
      w.prepare(null, f.root, f.capability, f.scope, consent, planned);
      applyCheckoutJournal(w, 1, f.root, edits, target => localVerification(target));
      await verifyAndActivateCheckoutJournal(w, 2, f.root, edits, async target => localVerification(target));
      w.revoke(3);
    });
    writeFileSync(f.config, tomlBefore);
    const newSelection = { ...f.scope, nodeExecutable: join(f.base, 'another-owned-inert-node.exe') };
    writeFileSync(newSelection.nodeExecutable, 'inert new selection');
    await run(f, w => w.prepare(4, join(f.base, 'other-checkout'), f.capability, newSelection, consent));
    const protectedRecord = JSON.parse(file(f.path)) as ProtectedRecord;
    const prior = protectedRecord.checkoutReceipts[0]!;
    expect(protectedRecord.scopes[0]?.nodeExecutable).toBe(newSelection.nodeExecutable);
    expect(prior.pin.nodeExecutable).toBe(oldPin.node);
    expect(prior.ownedBlockHashes.codexConfig).toBe(ownedBlockHash);
    const historicalPin = { node: prior.pin.nodeExecutable, entrypoint: entrypoint(prior.pin.version, prior.pin.digest, prior.pin.generation), registration: f.path };
    expect(planCodexConfigRestoration({ current: readFileSync(f.config), previous: { ownedBlockHash: prior.ownedBlockHashes.codexConfig, pin: historicalPin }, namespace: 'absent', tracked: false })).toEqual(desired);
    expect(file(f.config)).toBe(tomlBefore);
  });

  test('retains a first-install restoration requirement after its canceled write is cleaned', async () => {
    const f = fixture();
    const edits = f.edits.slice(1);
    await run(f, w => {
      prepare(w, f, null, edits);
      applyCheckoutJournal(w, 1, f.root, edits, target => localVerification(target));
      w.revoke(2);
    });
    writeFileSync(f.config, tomlBefore);
    await run(f, async w => {
      const cleaned = w.cleaned(3, f.root);
      expect(cleaned).toMatchObject({ revision: 4, revokedAt: 3, cleanupPending: [], checkoutReceipts: [], checkoutCleanup: [{ root: f.root, cutoff: 3 }] });
    });
    // Reopen the published tombstone: removing cleanupPending must not turn a
    // never-verified historical checkout into a new eligible worktree.
    await run(f, async w => {
      expect(w.read()).toMatchObject({ revision: 4, cleanupPending: [], checkoutReceipts: [], checkoutCleanup: [{ root: f.root, cutoff: 3 }] });
      const renewed = w.prepare(4, join(f.base, 'other-checkout'), f.capability, f.scope, consent);
      expect(renewed.revision).toBe(5);
      expect(() => w.prepare(5, f.root, f.capability, f.scope, undefined, request(edits))).toThrow(/checkout restoration requires fresh consent/i);
      expect(w.read()).toEqual(renewed);
      prepare(w, f, 5, edits);
      applyCheckoutJournal(w, 6, f.root, edits, target => localVerification(target));
      const restored = await verifyAndActivateCheckoutJournal(w, 7, f.root, edits, async target => localVerification(target));
      expect(restored).toMatchObject({ revision: 8, checkoutCleanup: [], checkoutReceipts: [{ root: f.root, revokedAt: 3, approval: consent }] });
    });
    expect(file(f.config)).toBe(tomlAfter);
  });

  test('serializes competing revoke, refuses a competing prepare, and rejects replay across cutoff', async () => {
    const f = fixture();
    await run(f, async w => {
      prepare(w, f);
      applyCheckoutJournal(w, 1, f.root, f.edits, target => localVerification(target));
      await verifyAndActivateCheckoutJournal(w, 3, f.root, f.edits, async target => localVerification(target));
    });
    const receipts = JSON.parse(file(f.path)).checkoutReceipts;
    const edits = [
      { ...f.edits[0]!, beforeHash: hash(ignoreAfter) },
      { ...f.edits[1]!, beforeHash: hash(tomlAfter) },
    ];
    await expect(run(f, async w => {
      const pending = prepare(w, f, 4, edits, nextGeneration);
      expect(() => w.prepare(5, join(f.base, 'other-checkout'), f.capability, f.scope, consent, request(edits))).toThrow(/another checkout transaction/i);
      expect(w.read()).toEqual(pending);
      applyCheckoutJournal(w, 5, f.root, edits, target => localVerification(target));
      return verifyAndActivateCheckoutJournal(w, 7, f.root, edits, async _target => {
        await expect(run(f, peer => peer.revoke(7))).resolves.toEqual({ status: 'busy' });
        return false as never;
      });
    })).rejects.toThrow(/local checkout verification/i);
    await expect(run(f, w => w.revoke(7))).resolves.toMatchObject({ value: { revision: 8, enabled: false, revokedAt: 8, checkoutReceipts: receipts, checkoutIntent: null } });
    await run(f, async w => {
      expect(() => applyCheckoutJournal(w, 7, f.root, edits, target => localVerification(target))).toThrow(/expected revision/i);
      expect(() => applyCheckoutJournal(w, 8, f.root, edits, target => localVerification(target))).toThrow(/no current intent/i);
      await expect(verifyAndActivateCheckoutJournal(w, 8, f.root, edits, async target => localVerification(target))).rejects.toThrow(/no current intent/i);
      expect(() => w.prepare(8, f.root, f.capability, f.scope, undefined, request(edits, nextGeneration))).toThrow(/fresh consent/i);
      expect(w.read()).toMatchObject({ revision: 8, revokedAt: 8, worktrees: [{ state: 'pending' }], checkoutReceipts: receipts, checkoutIntent: null });
    });
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(tomlAfter);
  }, 10_000);
});

describe('abrupt process interruption and independent reopen', () => {
  let child: string;
  beforeAll(() => {
    const output = mkdtempSync(join(tmpdir(), 'detent-checkout-child-build-'));
    const require = createRequire(import.meta.url);
    const compiler = join(dirname(require.resolve('typescript/package.json')), 'bin', 'tsc');
    execFileSync(process.execPath, [compiler, '--ignoreConfig', '--target', 'es2023', '--module', 'nodenext',
      '--strict', '--noUncheckedIndexedAccess', '--skipLibCheck', '--verbatimModuleSyntax', '--types', 'node',
      '--rootDir', fileURLToPath(new URL('../', import.meta.url)), '--outDir', output,
      fileURLToPath(new URL('./fixtures/checkout-journal-child.ts', import.meta.url))], { windowsHide: true, timeout: 15_000 });
    writeFileSync(join(output, 'package.json'), '{"type":"module"}');
    child = join(output, 'install', 'fixtures', 'checkout-journal-child.js');
  }, 20_000);

  function requestPath(f: Fixture): string {
    const edit = f.edits[1]!;
    const { dataRoot, root, binding, capability, scope } = f;
    const payload: CheckoutChildRequest = { dataRoot, root, binding, capability, scope, consent, intent: request([edit]),
      edit: { ...edit, after: edit.after!.toString('base64') } };
    const path = join(f.base, 'owned-child-request.json');
    writeFileSync(path, JSON.stringify(payload));
    return path;
  }

  function execute(path: string, mode: string) {
    return spawnSync(process.execPath, [child, path, mode], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  }

  test.each([
    ['intent', tomlBefore, 1, 0, 0, true],
    ['stage', tomlBefore, 1, 0, 1, true],
    ['rename', tomlAfter, 1, 0, 0, false],
    ['activation', tomlAfter, 2, 1, 0, false],
  ] as const)('reopens exact bytes after the writer is abruptly killed at %s', (mode, expectedToml, revision, completed, stageCount, replaced) => {
    const f = fixture();
    const path = requestPath(f);
    expect(execute(path, mode)).toMatchObject(killedChild);
    const pending = JSON.parse(file(f.path));
    const interruptedOwner = JSON.parse(file(f.owner));
    expect(interruptedOwner.state).toBe('held');
    expect(pending).toMatchObject({ revision, worktrees: [{ state: 'pending' }], checkoutReceipts: [], checkoutIntent: { completed } });
    expect(file(f.config)).toBe(expectedToml);
    expect(file(f.ignore)).toBe(ignoreBefore);
    const beforeInode = lstatSync(f.config, { bigint: true }).ino;
    const stages = readdirSync(dirname(f.config)).filter(name => name.startsWith('.detent-checkout-'));
    expect(stages.length).toBe(stageCount);

    const recovered = execute(path, 'recover');
    expect(recovered).toMatchObject({ status: 0, signal: null, stderr: '' });
    expect(JSON.parse(recovered.stdout)).toEqual({ status: 'ok', value: { reopened: revision, active: 3, transactionId: pending.checkoutIntent.id } });
    expect(file(f.config)).toBe(tomlAfter);
    expect(file(f.ignore)).toBe(ignoreBefore);
    expect(lstatSync(f.config, { bigint: true }).ino !== beforeInode).toBe(replaced);
    expect(readdirSync(dirname(f.config)).filter(name => name.startsWith('.detent-checkout-'))).toEqual(stages);
    expect(JSON.parse(file(f.owner))).toEqual({ ...interruptedOwner, state: 'abandoned' });
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 3, worktrees: [{ state: 'active' }], checkoutIntent: null,
      checkoutReceipts: [{ verifiedRevision: 3, transactionId: pending.checkoutIntent.id }] });
  }, 15_000);

  test('reopen refuses a third byte image after the first process dies', () => {
    const f = fixture();
    const path = requestPath(f);
    expect(execute(path, 'rename')).toMatchObject(killedChild);
    const pending = file(f.path);
    const third = tomlAfter + '# independent comment after process exit\r\n';
    writeFileSync(f.config, third);
    const recovered = execute(path, 'recover');
    expect(recovered).toMatchObject({ status: 1, signal: null, stdout: '' });
    expect(recovered.stderr).toMatch(/unexpected checkout bytes: .codex\/config.toml/i);
    expect(file(f.path)).toBe(pending);
    expect(file(f.config)).toBe(third);
    expect(file(f.ignore)).toBe(ignoreBefore);
  }, 15_000);

  test('a cooperating revoke process is busy while the install process owns its writer', async () => {
    const f = fixture();
    const path = requestPath(f);
    const holder = spawn(process.execPath, [child, path, 'hold'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    const exit = once(holder, 'exit');
    try {
      const [ready] = await once(holder.stdout, 'data', { signal: AbortSignal.timeout(5000) });
      expect(String(ready)).toBe('holding checkout writer\n');
      const pending = file(f.path);
      const busy = execute(path, 'revoke');
      expect(busy).toMatchObject({ status: 0, signal: null, stderr: '' });
      expect(JSON.parse(busy.stdout)).toEqual({ status: 'busy' });
      expect(file(f.path)).toBe(pending);
      expect(file(f.config)).toBe(tomlBefore);
    } finally {
      holder.kill('SIGKILL');
      await exit;
    }
    const revoked = execute(path, 'revoke');
    expect(revoked).toMatchObject({ status: 0, signal: null, stderr: '' });
    expect(JSON.parse(revoked.stdout)).toEqual({ status: 'ok', value: { revokedAt: 2 } });
    expect(file(f.config)).toBe(tomlBefore);
  }, 20_000);
});
