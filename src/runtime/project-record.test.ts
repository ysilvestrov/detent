import { describe, expect, test, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { parseRegistration, readAdmission, type Capability, type ProjectRegistration, type ProtectedCapability } from '../mcp/registration.js';
import { checkoutReceiptHash, checkoutTransactionId, parseProtectedRecord, projectIdFor, scopeHashFor, type CheckoutIntent, type CheckoutReceipt, type ProjectBinding, type ProtectedRecord, type Scope } from './project-record.js';

const identity = { version: '1.2.3', digest: 'a'.repeat(64) };
const paths = process.platform === 'win32'
  ? { mainRoot: String.raw`C:\repo`, gitCommonDir: String.raw`C:\repo\.git`, gitExecutable: String.raw`C:\Program Files\Git\cmd\git.exe`, nodeExecutable: String.raw`C:\Program Files\nodejs\node.exe`, reviewer: String.raw`C:\Tools\claude.exe` }
  : { mainRoot: '/repo', gitCommonDir: '/repo/.git', gitExecutable: '/usr/bin/git', nodeExecutable: '/usr/bin/node', reviewer: '/opt/bin/claude' };
const binding: ProjectBinding = {
  mainRoot: paths.mainRoot, gitCommonDir: paths.gitCommonDir, gitExecutable: paths.gitExecutable,
  gitCommonIdentity: { dev: '0', ino: '9007199254740993' },
};
const capability = { ...identity, reviewers: [{ provider: 'anthropic' as const, id: 'claude' as const, executable: paths.reviewer, model: 'claude-haiku-5-5' as const }] };
const scope: Scope = { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable: paths.nodeExecutable };
const retiredScope: Scope = { ...scope, setupPolicy: 'standard-contract-v2' };
const approval = { source: 'interactive-user' as const, operatorAssumption: ':workspace' as const };
const generation = '00000000-0000-4000-8000-000000000001';
const ownedBlockHashes = { agents: null, claude: null, configIgnore: null, codexConfig: 'c'.repeat(64) };
const inertCheckoutReceipt = (root: string, scopeHash: string, verifiedRevision: number, nodeExecutable = scope.nodeExecutable): CheckoutReceipt => ({
  root, pin: { ...identity, generation, nodeExecutable }, scopeHash, verifiedRevision, revokedAt: null, transactionId: 'd'.repeat(64), ownedBlockHashes, approval,
  verificationKind: 'local-file',
});

function record(): ProtectedRecord {
  const scopeHash = scopeHashFor(binding, capability, scope);
  return {
    ...binding, schemaVersion: 2, projectId: projectIdFor(binding), revision: 3, enabled: true,
    capabilities: [structuredClone(capability)],
    worktrees: [{ root: paths.mainRoot, configPath: join(paths.mainRoot, '.codex', 'config.toml'), ...identity, state: 'active' }],
    scopes: [{ ...identity, ...scope, scopeHash, ...approval }], cleanupPending: [], revokedAt: null,
    checkoutReceipts: [inertCheckoutReceipt(paths.mainRoot, scopeHash, 3)], checkoutIntent: null, checkoutCleanup: [],
  };
}

function pendingIntent() {
  const recordValue = record();
  recordValue.revision = 4;
  recordValue.worktrees[0]!.state = 'pending';
  const receipt = recordValue.checkoutReceipts[0]!;
  const unsigned = {
    root: receipt.root, pin: { ...receipt.pin, generation: '00000000-0000-4000-8000-000000000002' }, scopeHash: receipt.scopeHash,
    startedRevision: 4, revokedAt: null, previousPin: receipt.pin,
    previousReceiptHash: createHash('sha256').update(JSON.stringify(receipt)).digest('hex'),
    steps: [
      { subject: 'gitignore' as const, path: '.gitignore', beforeHash: null, afterHash: 'e'.repeat(64) },
      { subject: 'codexConfig' as const, path: '.codex/config.toml', beforeHash: 'd'.repeat(64), afterHash: 'f'.repeat(64) },
    ],
    ownedBlockHashes, approval: null,
  };
  const intent = { ...unsigned, id: checkoutTransactionId(recordValue.projectId, unsigned), completed: 0 };
  return { recordValue: { ...recordValue, checkoutIntent: intent }, intent };
}

describe('protected project scope hashing', () => {
  // Literal UTF-8 preimages were hashed independently with .NET SHA-256.
  test.skipIf(process.platform === 'win32')('pins the POSIX scope definition to an independent literal vector', () => {
    const projectPreimage = '["/repo","/repo/.git"]';
    const scopePreimage = '["detent-cross-review-scope-v3","codex-local-project","standard-contract-v2","f0abc302e0dbe8f81d66f41e35764729bf99a7f5b0a01e8eda57c16853e591ec","/repo","/repo/.git",["0","9007199254740993"],"/usr/bin/git","/usr/bin/node","1.2.3","aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","cross_review","approve","committed-text-only",[["anthropic","claude","/opt/bin/claude","claude-haiku-5-5"]]]';
    expect(createHash('sha256').update(projectPreimage).digest('hex')).toBe('f0abc302e0dbe8f81d66f41e35764729bf99a7f5b0a01e8eda57c16853e591ec');
    expect(createHash('sha256').update(scopePreimage).digest('hex')).toBe('d7373d1105a531da332a2abbf26dfa442bdc97c1ae02bfa3b027ffff33726cc4');
    expect(projectIdFor(binding)).toBe('f0abc302e0dbe8f81d66f41e35764729bf99a7f5b0a01e8eda57c16853e591ec');
    expect(scopeHashFor(binding, capability, retiredScope)).toBe('d7373d1105a531da332a2abbf26dfa442bdc97c1ae02bfa3b027ffff33726cc4');
  });

  test.skipIf(process.platform !== 'win32')('pins single-separator Windows paths and case coding to an independent literal vector', () => {
    const projectPreimage = String.raw`["c:\\repo","c:\\repo\\.git"]`;
    const scopePreimage = String.raw`["detent-cross-review-scope-v3","codex-local-project","standard-contract-v2","ef20d1b88846e1225e045639d24fe15eca9424304be8a8947e36517e626eb1a1","C:\\repo","C:\\repo\\.git",["0","9007199254740993"],"C:\\Program Files\\Git\\cmd\\git.exe","C:\\Program Files\\nodejs\\node.exe","1.2.3","aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","cross_review","approve","committed-text-only",[["anthropic","claude","C:\\Tools\\claude.exe","claude-haiku-5-5"]]]`;
    expect(JSON.parse(projectPreimage)).toEqual([String.raw`c:\repo`, String.raw`c:\repo\.git`]);
    expect(createHash('sha256').update(projectPreimage).digest('hex')).toBe('ef20d1b88846e1225e045639d24fe15eca9424304be8a8947e36517e626eb1a1');
    expect(createHash('sha256').update(scopePreimage).digest('hex')).toBe('01f91b62515b5e4828d67e2911a1261d624250198d4abcaae6a9a981fedf7171');
    expect(projectIdFor(binding)).toBe('ef20d1b88846e1225e045639d24fe15eca9424304be8a8947e36517e626eb1a1');
    expect(scopeHashFor(binding, capability, retiredScope)).toBe('01f91b62515b5e4828d67e2911a1261d624250198d4abcaae6a9a981fedf7171');
    const distinct = { ...binding, mainRoot: binding.mainRoot.toUpperCase(), gitCommonDir: binding.gitCommonDir.toUpperCase() };
    expect(projectIdFor(distinct)).toBe(projectIdFor(binding));
    expect(scopeHashFor(distinct, capability, retiredScope)).not.toBe(scopeHashFor(binding, capability, retiredScope));
  });

  test.skipIf(process.platform === 'win32')('pins the current POSIX scope hash', () => {
    expect(scopeHashFor(binding, capability, scope)).toBe('50d70c64fdb03d681bba19a3a7d17d27c5ef2faef58c809e4feac14805647a47');
  });

  test.skipIf(process.platform !== 'win32')('pins the current Windows scope hash', () => {
    expect(scopeHashFor(binding, capability, scope)).toBe('dcaca23af7de8e0e900805aea53d5c6a3aec8b3d58cd29bb945c3d5b6c7c37d1');
  });

  test.skipIf(process.platform === 'win32')('accepts a parsed protected record as a typed POSIX binding', () => {
    const parsed: ProtectedRecord = parseProtectedRecord(record());
    const protectedBinding: ProjectBinding = parsed;
    expect(scopeHashFor(protectedBinding, capability, retiredScope)).toBe('d7373d1105a531da332a2abbf26dfa442bdc97c1ae02bfa3b027ffff33726cc4');
  });

  test.skipIf(process.platform !== 'win32')('accepts a parsed protected record as a typed Windows binding', () => {
    const parsed: ProtectedRecord = parseProtectedRecord(record());
    const protectedBinding: ProjectBinding = parsed;
    expect(scopeHashFor(protectedBinding, capability, retiredScope)).toBe('01f91b62515b5e4828d67e2911a1261d624250198d4abcaae6a9a981fedf7171');
  });

  test('excludes Git executable from project identity', () => {
    expect(projectIdFor({ ...binding, gitExecutable: `${binding.gitExecutable}-other` })).toBe(projectIdFor(binding));
  });

  test('ignores readiness target selection when hashing the same authority', () => {
    const cliDiagnostics = { ...scope, hosts: ['codex-cli'] };
    const cliAndDesktopDiagnostics = { ...scope, hosts: ['codex-cli', 'codex-desktop'] };
    expect(scopeHashFor(binding, capability, cliDiagnostics)).toBe(scopeHashFor(binding, capability, cliAndDesktopDiagnostics));
  });

  test.each<[string, ProjectBinding, ProtectedCapability, Scope]>([
    ['Node', binding, capability, { ...scope, nodeExecutable: `${scope.nodeExecutable}-other` }],
    ['Git', { ...binding, gitExecutable: `${binding.gitExecutable}-other` }, capability, scope],
    ['repository', { ...binding, mainRoot: `${binding.mainRoot}-other` }, capability, scope],
    ['common directory', { ...binding, gitCommonDir: `${binding.gitCommonDir}-other` }, capability, scope],
    ['metadata identity', { ...binding, gitCommonIdentity: { dev: '0', ino: '9007199254740992' } }, capability, scope],
    ['reviewer executable', binding, { ...capability, reviewers: [{ ...capability.reviewers[0]!, executable: `${paths.reviewer}-other` }] }, scope],
    ['version', binding, { ...capability, version: '1.2.4' }, scope],
    ['digest', binding, { ...capability, digest: 'b'.repeat(64) }, scope],
  ])('binds %s into the scope hash', (_label, changedBinding, changedCapability, changedScope) => {
    expect(scopeHashFor(changedBinding, changedCapability, changedScope)).not.toBe(scopeHashFor(binding, capability, scope));
  });

  test.each([
    ['unsupported model', { ...capability.reviewers[0], model: 'claude-sonnet-4-6' }, /model/i],
    ['no model', { ...capability.reviewers[0], model: undefined }, /model/i],
    ['model alias', { ...capability.reviewers[0], model: 'haiku' }, /model/i],
    ['another provider', { ...capability.reviewers[0], provider: 'openai' }, /provider/i],
    ['another reviewer ID', { ...capability.reviewers[0], id: 'codex' }, /reviewer/i],
  ] as const)('does not authorize %s', (_label, reviewer, error) => {
    expect(() => scopeHashFor(binding, { ...capability, reviewers: [reviewer] } as unknown as ProtectedCapability, scope)).toThrow(error);
  });

  test.each([
    ['unknown consumer scope', { ...scope, consumerScope: 'codex-cli' }, /consumer scope/i],
    ['strict setup policy', { ...scope, setupPolicy: 'strict-v1' }, /setup policy/i],
    ['prior standard contract', { ...scope, setupPolicy: 'standard-contract-v1' }, /setup policy/i],
    ['local configuration probe', { ...scope, setupPolicy: 'local-config-probe-v1' }, /setup policy/i],
  ] as const)('does not hash %s as supported consent', (_label, change, error) => {
    expect(() => scopeHashFor(binding, capability, change as unknown as Scope)).toThrow(error);
  });

  test.each(['relative', `${paths.mainRoot}${sep}..${sep}repo`, `${paths.mainRoot}${sep}${sep}child`, paths.mainRoot + sep])('rejects noncanonical binding spelling %s', (mainRoot) => {
    expect(() => projectIdFor({ ...binding, mainRoot })).toThrow(/path|absolute|canonical/i);
  });
  test.skipIf(process.platform !== 'win32')('rejects a drive-unspecified Windows path', () => {
    expect(() => projectIdFor({ ...binding, mainRoot: String.raw`\repo` })).toThrow(/canonical/i);
  });
});

describe('protected project records', () => {
  test('round-trips an active local-config-v1 record', () => {
    const scopeHash = process.platform === 'win32'
      ? 'dcaca23af7de8e0e900805aea53d5c6a3aec8b3d58cd29bb945c3d5b6c7c37d1'
      : '50d70c64fdb03d681bba19a3a7d17d27c5ef2faef58c809e4feac14805647a47';
    const value = {
      ...record(),
      scopes: [{ ...identity, ...scope, scopeHash, ...approval }],
      checkoutReceipts: [inertCheckoutReceipt(paths.mainRoot, scopeHash, 3)],
    };
    expect(parseProtectedRecord(JSON.parse(JSON.stringify(value)))).toEqual(value);
  });

  test('requires local-file provenance for an active current receipt', () => {
    const missing = record();
    delete missing.checkoutReceipts[0]!.verificationKind;
    expect(() => parseProtectedRecord(missing)).toThrow(/local-file|verification kind/i);

    const unknown = record() as unknown as Record<string, unknown>;
    const receipts = unknown.checkoutReceipts as Record<string, unknown>[];
    receipts[0]!.verificationKind = 'native-config';
    expect(() => parseProtectedRecord(unknown)).toThrow(/verification kind/i);
  });

  test('preserves a legacy receipt shape, hash, intent link, and archive link without inventing provenance', () => {
    const { recordValue, intent } = pendingIntent();
    const legacyReceipt = recordValue.checkoutReceipts[0]!;
    delete legacyReceipt.verificationKind;
    const baseline = process.platform === 'win32'
      ? '90151b94393fcd52bdf989a1f1dab9d06334a7fc06963288fc781886fa07e83c'
      : '16724f1da635652fabefcd4a355b1dfa87b1061d377b6e9c4352b12ca05250f3';
    expect(createHash('sha256').update(JSON.stringify(legacyReceipt)).digest('hex')).toBe(baseline);
    expect(checkoutReceiptHash(legacyReceipt)).toBe(baseline);
    intent.previousReceiptHash = baseline;
    const { id: _oldId, completed, ...unsigned } = intent;
    recordValue.checkoutIntent = { ...intent, id: checkoutTransactionId(recordValue.projectId, unsigned), completed };

    const parsedIntent = parseProtectedRecord(recordValue);
    expect(parsedIntent.checkoutReceipts[0]).toEqual(legacyReceipt);
    expect(Object.hasOwn(parsedIntent.checkoutReceipts[0]!, 'verificationKind')).toBe(false);
    expect(parsedIntent.checkoutIntent?.previousReceiptHash).toBe(baseline);

    const retired: ProtectedRecord = structuredClone(recordValue);
    retired.enabled = false;
    retired.scopes = [];
    retired.revision = 5;
    retired.revokedAt = 5;
    retired.checkoutIntent = null;
    retired.checkoutCleanup = [{
      root: paths.mainRoot, cutoff: 5, transactionId: 'e'.repeat(64), previousReceiptHash: baseline,
      pin: legacyReceipt.pin, beforeHash: 'd'.repeat(64), afterHash: 'f'.repeat(64), ownedBlockHash: ownedBlockHashes.codexConfig,
    }];
    const parsedRetired = parseProtectedRecord(retired);
    expect(parsedRetired.checkoutCleanup[0]!.previousReceiptHash).toBe(baseline);
    expect(Object.hasOwn(parsedRetired.checkoutReceipts[0]!, 'verificationKind')).toBe(false);
  });

  test('validates nonexistent offline inventory and preserves protected admission fields', () => {
    const value = record();
    const offline = join(paths.mainRoot, 'offline');
    value.worktrees.push({ root: offline, configPath: join(offline, '.codex', 'config.toml'), ...identity, state: 'pending' });
    value.cleanupPending = [offline];
    value.revokedAt = 1;
    value.checkoutReceipts[0]!.revokedAt = 1;
    expect(parseProtectedRecord(value)).toEqual(value);
    expect(() => parseRegistration(value)).toThrow(/registration/i);
  });

  test('accepts only pending checkouts and empty scopes when disabled', () => {
    const value = record();
    value.enabled = false;
    value.scopes = [];
    value.worktrees[0]!.state = 'pending';
    value.revision = 4;
    value.revokedAt = value.revision;
    expect(parseProtectedRecord(value)).toEqual(value);
  });

  test.each([
    [null, 3], [1, 3], [1, 4],
  ])('rejects a historical cutoff %s with verification revision %s at or after revoke', (oldCutoff, verifiedRevision) => {
    const value = record();
    value.enabled = false;
    value.scopes = [];
    value.worktrees[0]!.state = 'pending';
    value.revision = 4;
    value.revokedAt = 3;
    value.checkoutReceipts[0]!.revokedAt = oldCutoff;
    value.checkoutReceipts[0]!.verifiedRevision = verifiedRevision!;
    expect(() => parseProtectedRecord(value)).toThrow(/receipt chronology/i);
  });

  test('allows a missing scope only for a capability without an active checkout', () => {
    const value = record();
    value.capabilities.push({ ...structuredClone(capability), digest: 'b'.repeat(64) });
    const offline = join(paths.mainRoot, 'offline');
    value.worktrees.push({ root: offline, configPath: join(offline, '.codex', 'config.toml'), ...identity, digest: 'b'.repeat(64), state: 'pending' });
    expect(parseProtectedRecord(value)).toEqual(value);
    value.worktrees[1]!.state = 'active';
    expect(() => parseProtectedRecord(value)).toThrow(/scope/i);
  });

  const invalid: [string, (value: ProtectedRecord) => unknown][] = [
    ['unknown top-level field', value => ({ ...value, approved: true })],
    ['negative metadata device', value => ({ ...value, gitCommonIdentity: { dev: '-1', ino: '2' } })],
    ['leading-zero device', value => ({ ...value, gitCommonIdentity: { dev: '00', ino: '2' } })],
    ['zero inode', value => ({ ...value, gitCommonIdentity: { dev: '0', ino: '0' } })],
    ['leading-zero inode', value => ({ ...value, gitCommonIdentity: { dev: '0', ino: '02' } })],
    ['nondecimal inode', value => ({ ...value, gitCommonIdentity: { dev: '0', ino: '2e1' } })],
    ['extra metadata field', value => ({ ...value, gitCommonIdentity: { dev: '0', ino: '2', legacy: '3' } })],
    ['wrong schema', value => ({ ...value, schemaVersion: 1 })],
    ['mismatched project identity', value => ({ ...value, projectId: 'a'.repeat(64) })],
    ['duplicate capability', value => ({ ...value, capabilities: [...value.capabilities, value.capabilities[0]] })],
    ['unknown capability field', value => ({ ...value, capabilities: [{ ...value.capabilities[0], approved: true }] })],
    ['duplicate reviewer', value => ({ ...value, capabilities: [{ ...capability, reviewers: [...capability.reviewers, capability.reviewers[0]] }] })],
    ['unknown reviewer', value => ({ ...value, capabilities: [{ ...capability, reviewers: [{ id: 'unknown', executable: paths.reviewer }] }] })],
    ['unknown reviewer field', value => ({ ...value, capabilities: [{ ...capability, reviewers: [{ ...capability.reviewers[0], approved: true }] }] })],
    ['duplicate worktree', value => ({ ...value, worktrees: [...value.worktrees, value.worktrees[0]] })],
    ['unknown worktree field', value => ({ ...value, worktrees: [{ ...value.worktrees[0], approved: true }] })],
    ['mismatched worktree pin', value => ({ ...value, worktrees: [{ ...value.worktrees[0], digest: 'b'.repeat(64) }] })],
    ['duplicate scope', value => ({ ...value, scopes: [...value.scopes, value.scopes[0]] })],
    ['unknown scope field', value => ({ ...value, scopes: [{ ...value.scopes[0], approved: true }] })],
    ['readiness targets in scope', value => ({ ...value, scopes: [{ ...value.scopes[0], hosts: ['codex-cli'] }] })],
    ['readiness evidence in scope', value => ({ ...value, scopes: [{ ...value.scopes[0], nativeProtectionVerified: true }] })],
    ['wrong operator assumption', value => ({ ...value, scopes: [{ ...value.scopes[0], operatorAssumption: 'unrestricted' }] })],
    ['missing operator assumption', value => ({ ...value, scopes: [{ ...value.scopes[0], operatorAssumption: undefined }] })],
    ['unknown source', value => ({ ...value, scopes: [{ ...value.scopes[0], source: 'environment-flag' }] })],
    ['hash mismatch', value => ({ ...value, scopes: [{ ...value.scopes[0], scopeHash: 'b'.repeat(64) }] })],
    ['malformed hash', value => ({ ...value, scopes: [{ ...value.scopes[0], scopeHash: 'ABC' }] })],
    ['scope without capability', value => ({ ...value, scopes: [{ ...value.scopes[0], digest: 'b'.repeat(64) }] })],
    ['active checkout without scope', value => ({ ...value, scopes: [] })],
    ['relative Node path', value => ({ ...value, scopes: [{ ...value.scopes[0], nodeExecutable: 'node' }] })],
    ['unnormalized Node path', value => ({ ...value, scopes: [{ ...value.scopes[0], nodeExecutable: `${paths.nodeExecutable}${sep}..${sep}node` }] })],
    ['disabled active checkout', value => ({ ...value, enabled: false, scopes: [] })],
    ['disabled scopes', value => ({ ...value, enabled: false, worktrees: value.worktrees.map(w => ({ ...w, state: 'pending' })) })],
    ['zero cutoff', value => ({ ...value, revokedAt: 0 })],
    ['future cutoff', value => ({ ...value, revokedAt: 4 })],
    ['fractional cutoff', value => ({ ...value, revokedAt: 1.5 })],
    ['string cutoff', value => ({ ...value, revokedAt: '1' })],
    ['noninventory cleanup', value => ({ ...value, cleanupPending: [join(paths.mainRoot, 'unknown')] })],
    ['duplicate cleanup', value => ({ ...value, cleanupPending: [paths.mainRoot, paths.mainRoot] })],
    ['cleanup without cutoff', value => ({ ...value, worktrees: value.worktrees.map(tree => ({ ...tree, state: 'pending' })), cleanupPending: [paths.mainRoot] })],
    ['active root pending cleanup', value => ({ ...value, revision: 5, revokedAt: 2, checkoutReceipts: value.checkoutReceipts.map(receipt => ({ ...receipt, revokedAt: 2 })), cleanupPending: [paths.mainRoot] })],
    ['relative cleanup', value => ({ ...value, cleanupPending: ['repo'] })],
    ['nonarray scopes', value => ({ ...value, scopes: {} })],
    ['nonarray cleanup', value => ({ ...value, cleanupPending: {} })],
    ['active root with no verification receipt', value => ({ ...value, checkoutReceipts: [] })],
    ['active root with revoked receipt', value => ({ ...value, revokedAt: 2 })],
    ['active root under different consent', value => ({ ...value, checkoutReceipts: [{ ...value.checkoutReceipts[0], scopeHash: 'f'.repeat(64) }] })],
    ['receipt root outside inventory', value => ({ ...value, checkoutReceipts: [{ ...value.checkoutReceipts[0], root: join(paths.mainRoot, 'unknown') }] })],
    ['unknown receipt field', value => ({ ...value, checkoutReceipts: [{ ...value.checkoutReceipts[0], verified: true }] })],
  ];
  test.each(invalid)('rejects %s through the protected parser', (_label, change) => {
    const value = change(record());
    expect(() => parseProtectedRecord(value)).toThrow();
  });

  test.each(['gitCommonIdentity', 'scopes', 'cleanupPending', 'revokedAt', 'projectId', 'checkoutReceipts', 'checkoutIntent', 'checkoutCleanup'])('rejects missing required field %s', field => {
    const value = { ...record() } as Record<string, unknown>;
    delete value[field];
    expect(() => parseProtectedRecord(value)).toThrow();
  });

  test('accepts trusted native-host event attribution without changing its hash', () => {
    const value = record();
    value.scopes[0]!.source = 'native-host-approval';
    expect(parseProtectedRecord(value)).toEqual(value);
  });

  test('round-trips a current intent and preserves earlier verified ownership', () => {
    const { recordValue, intent } = pendingIntent();
    expect(parseProtectedRecord(recordValue)).toEqual(recordValue);
    expect(parseProtectedRecord({ ...recordValue, revision: 5, checkoutIntent: { ...intent, completed: 1 } })).toEqual({
      ...recordValue, revision: 5, checkoutIntent: { ...intent, completed: 1 },
    });
  });

  test('refuses a current intent after its prior owned receipt changes', () => {
    const { recordValue } = pendingIntent();
    recordValue.checkoutReceipts[0] = { ...recordValue.checkoutReceipts[0]!, ownedBlockHashes: { ...ownedBlockHashes, codexConfig: 'e'.repeat(64) } };
    expect(() => parseProtectedRecord(recordValue)).toThrow(/previous receipt/i);
  });

  test.each<[string, (intent: CheckoutIntent) => object, RegExp]>([
    ['arbitrary destination', intent => ({ ...intent, steps: [{ ...intent.steps[0], path: '../.gitignore' }, intent.steps[1]] }), /subject or path/i],
    ['duplicate destination', intent => ({ ...intent, steps: [intent.steps[0], ...intent.steps] }), /duplicate/i],
    ['config before other files', intent => ({ ...intent, steps: [...intent.steps].reverse() }), /final step/i],
    ['foreign content field', intent => ({ ...intent, steps: [{ ...intent.steps[0], data: 'foreign config' }, intent.steps[1]] }), /unknown or missing/i],
    ['generation traversal', intent => ({ ...intent, pin: { ...intent.pin, generation: '../other' } }), /generation/i],
    ['unlinked previous pin', intent => ({ ...intent, previousPin: null }), /previous receipt/i],
    ['old cutoff', intent => ({ ...intent, revokedAt: 1 }), /cutoff/i],
    ['checkpoint with no revision', intent => ({ ...intent, completed: 1 }), /checkpoint/i],
    ['changed step hash with original transaction ID', intent => ({ ...intent, steps: [{ ...intent.steps[0], afterHash: 'a'.repeat(64) }, intent.steps[1]] }), /transaction identity/i],
  ])('rejects %s in checkout intent', (_name, change, error) => {
    const { recordValue, intent } = pendingIntent();
    expect(() => parseProtectedRecord({ ...recordValue, checkoutIntent: change(intent) })).toThrow(error);
  });
});

function gitFixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-protected-admission-')));
  const main = join(base, 'main');
  mkdirSync(main);
  const gitExecutable = realpathSync.native(resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim(), process.platform === 'win32' ? 'git.exe' : 'git'));
  execFileSync(gitExecutable, ['init', '-q', '-b', 'main'], { cwd: main, windowsHide: true });
  const reviewer = join(base, 'reviewer.exe');
  writeFileSync(reviewer, 'regular inert fixture, never executed');
  const gitCommonDir = realpathSync.native(join(main, '.git'));
  const { dev, ino } = lstatSync(gitCommonDir, { bigint: true });
  const fixtureBinding = {
    mainRoot: realpathSync.native(main), gitCommonDir, gitExecutable,
    gitCommonIdentity: { dev: String(dev), ino: String(ino) },
  };
  const fixtureCapability = { ...capability, reviewers: [{ ...capability.reviewers[0]!, executable: realpathSync.native(reviewer) }] };
  const fixtureScope: Scope = { ...scope, nodeExecutable: realpathSync.native(process.execPath) };
  const scopeHash = scopeHashFor(fixtureBinding, fixtureCapability, fixtureScope);
  const registration: ProtectedRecord = {
    ...fixtureBinding,
    schemaVersion: 2, projectId: projectIdFor(fixtureBinding), revision: 1, enabled: true,
    capabilities: [fixtureCapability],
    worktrees: [{ root: fixtureBinding.mainRoot, configPath: join(fixtureBinding.mainRoot, '.codex', 'config.toml'), ...identity, state: 'active' }],
    scopes: [{ ...identity, ...fixtureScope, scopeHash, ...approval }], cleanupPending: [], revokedAt: null,
    checkoutReceipts: [inertCheckoutReceipt(fixtureBinding.mainRoot, scopeHash, 1, fixtureScope.nodeExecutable)], checkoutIntent: null, checkoutCleanup: [],
  };
  const registrationPath = join(base, 'registration.json');
  writeFileSync(registrationPath, JSON.stringify(registration));
  return { registration, registrationPath, main: fixtureBinding.mainRoot, fixtureCapability, fixtureBinding, runGit: (args: string[]) =>
    execFileSync(gitExecutable, args, { cwd: main, windowsHide: true }) };
}

describe('protected snapshot admission', () => {
  test('admits a real Git checkout at the exact v2 runtime pin and rejects a different pin', async () => {
    const f = gitFixture();
    const result = await readAdmission(f.registrationPath, f.main, identity);
    expect(result).toEqual({ registration: f.registration, capability: f.fixtureCapability, root: f.main, gitExecutable: f.registration.gitExecutable });
    await expect(readAdmission(f.registrationPath, f.main, { ...identity, digest: 'b'.repeat(64) })).rejects.toThrow(/matching capability/i);
  });

  test('rejects malformed v2 consent metadata before admission', async () => {
    const f = gitFixture();
    f.registration.scopes[0]!.scopeHash = 'b'.repeat(64);
    writeFileSync(f.registrationPath, JSON.stringify(f.registration));
    await expect(readAdmission(f.registrationPath, f.main, identity)).rejects.toThrow(/scope/i);
  });

  test('denies another real Git directory at the registered spelling', async () => {
    const f = gitFixture();
    // Keep both filesystem objects alive so the OS cannot recycle the old inode.
    renameSync(f.fixtureBinding.gitCommonDir, join(f.main, '.git-old'));
    f.runGit(['init', '-q', '-b', 'main']);
    const { dev, ino } = lstatSync(f.fixtureBinding.gitCommonDir, { bigint: true });
    expect({ dev: String(dev), ino: String(ino) }).not.toEqual(f.fixtureBinding.gitCommonIdentity);
    await expect(readAdmission(f.registrationPath, f.main, identity)).rejects.toThrow(/metadata identity/i);
  });

  test('ordinary commits and branch switches preserve metadata identity and admission', async () => {
    const f = gitFixture();
    await expect(readAdmission(f.registrationPath, f.main, identity)).resolves.toMatchObject({ root: f.main });
    f.runGit(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'first commit']);
    f.runGit(['switch', '-qc', 'fixture-feature']);
    const { dev, ino } = lstatSync(f.fixtureBinding.gitCommonDir, { bigint: true });
    expect({ dev: String(dev), ino: String(ino) }).toEqual(f.fixtureBinding.gitCommonIdentity);
    await expect(readAdmission(f.registrationPath, f.main, identity)).resolves.toMatchObject({ root: f.main });
  });

  test.skipIf(process.platform !== 'win32')('rejects a case-distinct native checkout that collides with the registered root (injected)', async () => {
    const f = gitFixture();
    const distinct = join(resolve(f.main, '..'), 'MAIN');
    const native = realpathSync.native;
    const canonical = vi.spyOn(realpathSync, 'native').mockImplementation(((path: string) =>
      path === distinct ? distinct : native(path)) as typeof native);
    try {
      await expect(readAdmission(f.registrationPath, distinct, identity)).rejects.toThrow(/active registered worktree/i);
    } finally { canonical.mockRestore(); }
  });

  test('reads the same real Git fixture through the unchanged manual v1 format', async () => {
    const f = gitFixture();
    const { gitCommonIdentity: _metadata, scopes: _scopes, cleanupPending: _cleanup, revokedAt: _cutoff,
      checkoutReceipts: _receipts, checkoutIntent: _intent, checkoutCleanup: _archive, ...fields } = f.registration;
    const manualCapability: Capability = { ...identity, reviewers: [{ id: 'claude', executable: f.fixtureCapability.reviewers[0]!.executable }] };
    const projected: ProjectRegistration = { ...fields, schemaVersion: 1, projectId: 'manual-v1', capabilities: [manualCapability] };
    writeFileSync(f.registrationPath, JSON.stringify(projected));
    expect((await readAdmission(f.registrationPath, f.main, identity)).registration).toEqual(projected);
  });
});
