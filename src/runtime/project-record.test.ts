import { describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { parseRegistration, readAdmission, type Capability } from '../mcp/registration.js';
import { parseProtectedAdmission, parseProtectedRecord, projectIdFor, scopeHashFor, type ProjectBinding, type ProtectedRecord, type Scope } from './project-record.js';

const identity = { version: '1.2.3', digest: 'a'.repeat(64) };
const paths = process.platform === 'win32'
  ? { mainRoot: String.raw`C:\repo`, gitCommonDir: String.raw`C:\repo\.git`, gitExecutable: String.raw`C:\Program Files\Git\cmd\git.exe`, nodeExecutable: String.raw`C:\Program Files\nodejs\node.exe`, reviewer: String.raw`C:\Tools\claude.exe` }
  : { mainRoot: '/repo', gitCommonDir: '/repo/.git', gitExecutable: '/usr/bin/git', nodeExecutable: '/usr/bin/node', reviewer: '/opt/bin/claude' };
const binding: ProjectBinding = { mainRoot: paths.mainRoot, gitCommonDir: paths.gitCommonDir, gitExecutable: paths.gitExecutable };
const capability: Capability = { ...identity, reviewers: [{ id: 'claude', executable: paths.reviewer, model: 'claude-haiku-5-5' }] };
const scope: Scope = { hosts: ['codex-desktop', 'codex-cli'], nodeExecutable: paths.nodeExecutable };

function record(): ProtectedRecord {
  return {
    ...binding, schemaVersion: 2, projectId: projectIdFor(binding), revision: 3, enabled: true,
    capabilities: [structuredClone(capability)],
    worktrees: [{ root: paths.mainRoot, configPath: join(paths.mainRoot, '.codex', 'config.toml'), ...identity, state: 'active' }],
    scopes: [{ ...identity, ...structuredClone(scope), scopeHash: scopeHashFor(binding, capability, scope), source: 'interactive-user' }],
    cleanupPending: [], revokedAt: null,
  };
}

describe('protected project scope hashing', () => {
  // Literal UTF-8 preimages were checked independently with node:crypto, without production helpers.
  test.skipIf(process.platform === 'win32')('pins the POSIX scope definition to an independent literal vector', () => {
    const projectPreimage = '["/repo","/repo/.git"]';
    const scopePreimage = '["detent-cross-review-scope-v1","f0abc302e0dbe8f81d66f41e35764729bf99a7f5b0a01e8eda57c16853e591ec","/usr/bin/git","/usr/bin/node","1.2.3","aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",["codex-cli","codex-desktop"],[["claude","/opt/bin/claude","claude-haiku-5-5"]]]';
    expect(createHash('sha256').update(projectPreimage).digest('hex')).toBe('f0abc302e0dbe8f81d66f41e35764729bf99a7f5b0a01e8eda57c16853e591ec');
    expect(createHash('sha256').update(scopePreimage).digest('hex')).toBe('d42719322aaf1f02abfb3d9af1c32ade4375c7679dd957686e895d8ca953ebb4');
    expect(projectIdFor(binding)).toBe('f0abc302e0dbe8f81d66f41e35764729bf99a7f5b0a01e8eda57c16853e591ec');
    expect(scopeHashFor(binding, capability, scope)).toBe('d42719322aaf1f02abfb3d9af1c32ade4375c7679dd957686e895d8ca953ebb4');
  });

  test.skipIf(process.platform !== 'win32')('pins single-separator Windows paths and case coding to an independent literal vector', () => {
    const projectPreimage = String.raw`["c:\\repo","c:\\repo\\.git"]`;
    const scopePreimage = String.raw`["detent-cross-review-scope-v1","ef20d1b88846e1225e045639d24fe15eca9424304be8a8947e36517e626eb1a1","c:\\program files\\git\\cmd\\git.exe","c:\\program files\\nodejs\\node.exe","1.2.3","aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",["codex-cli","codex-desktop"],[["claude","c:\\tools\\claude.exe","claude-haiku-5-5"]]]`;
    expect(JSON.parse(projectPreimage)).toEqual([String.raw`c:\repo`, String.raw`c:\repo\.git`]);
    expect(createHash('sha256').update(projectPreimage).digest('hex')).toBe('ef20d1b88846e1225e045639d24fe15eca9424304be8a8947e36517e626eb1a1');
    expect(createHash('sha256').update(scopePreimage).digest('hex')).toBe('e86c3b1ca636a194e0ca59bf842c25fc28d1fcd1d5ee5f84404a6a6a7dc9bf7b');
    expect(projectIdFor(binding)).toBe('ef20d1b88846e1225e045639d24fe15eca9424304be8a8947e36517e626eb1a1');
    expect(scopeHashFor(binding, capability, scope)).toBe('e86c3b1ca636a194e0ca59bf842c25fc28d1fcd1d5ee5f84404a6a6a7dc9bf7b');
    expect(scopeHashFor({ ...binding, mainRoot: binding.mainRoot.toUpperCase(), gitCommonDir: binding.gitCommonDir.toUpperCase(), gitExecutable: binding.gitExecutable.toUpperCase() }, { ...capability, reviewers: [{ ...capability.reviewers[0]!, executable: paths.reviewer.toUpperCase() }] }, { ...scope, nodeExecutable: scope.nodeExecutable.toUpperCase() })).toBe('e86c3b1ca636a194e0ca59bf842c25fc28d1fcd1d5ee5f84404a6a6a7dc9bf7b');
  });

  test.skipIf(process.platform === 'win32')('accepts a parsed protected record as a typed POSIX binding', () => {
    const parsed: ProtectedRecord = parseProtectedRecord(record());
    const protectedBinding: ProjectBinding = parsed;
    expect(scopeHashFor(binding, capability, scope)).toBe('d42719322aaf1f02abfb3d9af1c32ade4375c7679dd957686e895d8ca953ebb4');
    expect(scopeHashFor(protectedBinding, capability, scope)).toBe('d42719322aaf1f02abfb3d9af1c32ade4375c7679dd957686e895d8ca953ebb4');
  });

  test.skipIf(process.platform !== 'win32')('accepts a parsed protected record as a typed Windows binding', () => {
    const parsed: ProtectedRecord = parseProtectedRecord(record());
    const protectedBinding: ProjectBinding = parsed;
    expect(scopeHashFor(binding, capability, scope)).toBe('e86c3b1ca636a194e0ca59bf842c25fc28d1fcd1d5ee5f84404a6a6a7dc9bf7b');
    expect(scopeHashFor(protectedBinding, capability, scope)).toBe('e86c3b1ca636a194e0ca59bf842c25fc28d1fcd1d5ee5f84404a6a6a7dc9bf7b');
  });

  test('excludes Git executable from project identity and sorts hosts without mutating input', () => {
    expect(projectIdFor({ ...binding, gitExecutable: `${binding.gitExecutable}-other` })).toBe(projectIdFor(binding));
    expect(scopeHashFor(binding, capability, { ...scope, hosts: ['codex-cli', 'codex-desktop'] })).toBe(scopeHashFor(binding, capability, scope));
    expect(scope.hosts).toEqual(['codex-desktop', 'codex-cli']);
  });

  test.each([
    ['host', binding, capability, { ...scope, hosts: ['codex-cli'] }],
    ['Node', binding, capability, { ...scope, nodeExecutable: `${scope.nodeExecutable}-other` }],
    ['Git', { ...binding, gitExecutable: `${binding.gitExecutable}-other` }, capability, scope],
    ['repository', { ...binding, mainRoot: `${binding.mainRoot}-other` }, capability, scope],
    ['common directory', { ...binding, gitCommonDir: `${binding.gitCommonDir}-other` }, capability, scope],
    ['model', binding, { ...capability, reviewers: [{ ...capability.reviewers[0]!, model: 'another-model' }] }, scope],
    ['default model', binding, { ...capability, reviewers: [{ id: 'claude', executable: paths.reviewer }] }, scope],
    ['reviewer executable', binding, { ...capability, reviewers: [{ ...capability.reviewers[0]!, executable: `${paths.reviewer}-other` }] }, scope],
    ['version', binding, { ...capability, version: '1.2.4' }, scope],
    ['digest', binding, { ...capability, digest: 'b'.repeat(64) }, scope],
  ] as const)('binds %s into the scope hash', (_label, changedBinding, changedCapability, changedScope) => {
    expect(scopeHashFor(changedBinding, changedCapability as Capability, changedScope as Scope)).not.toBe(scopeHashFor(binding, capability, scope));
  });

  test.each(['relative', `${paths.mainRoot}${sep}..${sep}repo`, `${paths.mainRoot}${sep}${sep}child`])('rejects noncanonical binding spelling %s', (mainRoot) => {
    expect(() => projectIdFor({ ...binding, mainRoot })).toThrow(/path|absolute|canonical/i);
  });
});

describe('protected project records', () => {
  test('validates nonexistent offline inventory and returns only the explicit v1 admission projection', () => {
    const value = record();
    const offline = join(paths.mainRoot, 'offline');
    value.worktrees.push({ root: offline, configPath: join(offline, '.codex', 'config.toml'), ...identity, state: 'pending' });
    value.cleanupPending = [offline];
    value.revokedAt = 1;
    expect(parseProtectedRecord(value)).toEqual(value);
    const { scopes: _scopes, cleanupPending: _cleanup, revokedAt: _cutoff, ...fields } = value;
    expect(parseProtectedAdmission(value)).toEqual({ ...fields, schemaVersion: 1 });
    expect(() => parseRegistration(value)).toThrow(/registration/i);
  });

  test('accepts only pending checkouts and empty scopes when disabled', () => {
    const value = record();
    value.enabled = false;
    value.scopes = [];
    value.worktrees[0]!.state = 'pending';
    value.revokedAt = value.revision;
    expect(parseProtectedRecord(value)).toEqual(value);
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
    ['unknown host', value => ({ ...value, scopes: [{ ...value.scopes[0], hosts: ['other'] }] })],
    ['duplicate host', value => ({ ...value, scopes: [{ ...value.scopes[0], hosts: ['codex-cli', 'codex-cli'] }] })],
    ['empty hosts', value => ({ ...value, scopes: [{ ...value.scopes[0], hosts: [] }] })],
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
    ['relative cleanup', value => ({ ...value, cleanupPending: ['repo'] })],
    ['nonarray scopes', value => ({ ...value, scopes: {} })],
    ['nonarray cleanup', value => ({ ...value, cleanupPending: {} })],
  ];
  test.each(invalid)('rejects %s through both full and admission parsers', (_label, change) => {
    const value = change(record());
    expect(() => parseProtectedRecord(value)).toThrow();
    expect(() => parseProtectedAdmission(value)).toThrow();
  });

  test.each(['scopes', 'cleanupPending', 'revokedAt', 'projectId'])('rejects missing required field %s', field => {
    const value = { ...record() } as Record<string, unknown>;
    delete value[field];
    expect(() => parseProtectedRecord(value)).toThrow();
  });

  test('accepts trusted native-host event attribution without changing its hash', () => {
    const value = record();
    value.scopes[0]!.source = 'native-host-approval';
    expect(parseProtectedRecord(value)).toEqual(value);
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
  const fixtureBinding = { mainRoot: realpathSync.native(main), gitCommonDir: realpathSync.native(join(main, '.git')), gitExecutable };
  const fixtureCapability: Capability = { ...identity, reviewers: [{ id: 'claude', executable: realpathSync.native(reviewer) }] };
  const fixtureScope: Scope = { hosts: ['codex-cli'], nodeExecutable: realpathSync.native(process.execPath) };
  const registration: ProtectedRecord = {
    ...fixtureBinding, schemaVersion: 2, projectId: projectIdFor(fixtureBinding), revision: 1, enabled: true,
    capabilities: [fixtureCapability],
    worktrees: [{ root: fixtureBinding.mainRoot, configPath: join(fixtureBinding.mainRoot, '.codex', 'config.toml'), ...identity, state: 'active' }],
    scopes: [{ ...identity, ...fixtureScope, scopeHash: scopeHashFor(fixtureBinding, fixtureCapability, fixtureScope), source: 'interactive-user' }],
    cleanupPending: [], revokedAt: null,
  };
  const registrationPath = join(base, 'registration.json');
  writeFileSync(registrationPath, JSON.stringify(registration));
  return { registration, registrationPath, main: fixtureBinding.mainRoot, fixtureCapability };
}

describe('protected snapshot admission', () => {
  test('admits a real Git checkout at the exact v2 runtime pin and rejects a different pin', async () => {
    const f = gitFixture();
    const result = await readAdmission(f.registrationPath, f.main, identity);
    expect(result).toEqual({ registration: parseProtectedAdmission(f.registration), capability: f.fixtureCapability, root: f.main, gitExecutable: f.registration.gitExecutable });
    await expect(readAdmission(f.registrationPath, f.main, { ...identity, digest: 'b'.repeat(64) })).rejects.toThrow(/matching capability/i);
  });

  test('rejects malformed v2 consent metadata before admission', async () => {
    const f = gitFixture();
    f.registration.scopes[0]!.scopeHash = 'b'.repeat(64);
    writeFileSync(f.registrationPath, JSON.stringify(f.registration));
    await expect(readAdmission(f.registrationPath, f.main, identity)).rejects.toThrow(/scope/i);
  });

  test('reads the same real Git fixture through the unchanged manual v1 format', async () => {
    const f = gitFixture();
    const projected = parseProtectedAdmission(f.registration);
    projected.projectId = 'manual-v1';
    writeFileSync(f.registrationPath, JSON.stringify(projected));
    expect((await readAdmission(f.registrationPath, f.main, identity)).registration).toEqual(projected);
  });
});
