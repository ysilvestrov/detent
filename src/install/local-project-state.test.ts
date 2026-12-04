import { afterEach, describe, expect, test } from 'vitest';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectBinding, Scope } from '../runtime/project-record.js';
import { withProjectWriter } from '../runtime/project-writer.js';
import type { ProtectedCapability } from '../mcp/registration.js';
import { projectRegistrationPath } from '../runtime/project-writer.js';
import { locateLocalProjectState, locateLocalProjectStateAt } from './local-project-state.js';

const fixtures: string[] = [];
const consent = { source: 'interactive-user', operatorAssumption: ':workspace' } as const;

async function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-locator-')));
  fixtures.push(base);
  const checkout = join(base, 'workspace', 'repo');
  const appData = join(base, 'profile', 'AppData', 'Local');
  const dataRoot = join(appData, 'detent');
  const tempRoot = join(base, 'unrelated-temp');
  const gitCommonDir = join(checkout, '.git');
  mkdirSync(gitCommonDir, { recursive: true }); mkdirSync(dataRoot, { recursive: true }); mkdirSync(tempRoot);
  const gitExecutable = join(base, 'git-fixture'); writeFileSync(gitExecutable, 'inert');
  const identity = lstatSync(gitCommonDir, { bigint: true });
  const binding: ProjectBinding = { mainRoot: checkout, gitCommonDir,
    gitCommonIdentity: { dev: String(identity.dev), ino: String(identity.ino) }, gitExecutable };
  const reviewer = join(base, 'reviewer-fixture'); writeFileSync(reviewer, 'inert');
  const capability: ProtectedCapability = { version: '1.2.3', digest: 'a'.repeat(64),
    reviewers: [{ provider: 'anthropic', id: 'claude', executable: reviewer, model: 'claude-haiku-5-5' }] };
  const scope: Scope = { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable: process.execPath };
  await withProjectWriter(dataRoot, binding, writer => writer.prepare(null, checkout, capability, scope, consent));
  const cwd = join(checkout, 'nested', 'directory');
  mkdirSync(cwd, { recursive: true });
  return { base, checkout, cwd, appData, dataRoot, tempRoot, binding, capability, scope };
}

afterEach(() => { for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true }); });

function locate(f: Awaited<ReturnType<typeof fixture>>, overrides: Record<string, string> = {}) {
  return locateLocalProjectStateAt({ cwd: f.cwd, localAppDataRoot: f.appData, dataRoot: f.dataRoot, tempRoot: f.tempRoot, ...overrides });
}

test.skipIf(process.platform === 'win32')('declines local project lookup on non-Windows hosts', () => {
  expect(locateLocalProjectState()).toEqual({ status: 'not-found', reason: 'local project state lookup is Windows-only' });
});

describe.skipIf(process.platform !== 'win32')('read-only local project locator', () => {
  test('finds the one exact registered project containing canonical cwd without starting Git', async () => {
    const f = await fixture();

    const result = locate(f);

    expect(result).toMatchObject({ status: 'found', dataRoot: f.dataRoot, binding: f.binding,
      root: f.checkout, record: { mainRoot: f.checkout, worktrees: [{ root: f.checkout }] } });
  });

  test('does not associate a neighboring unregistered checkout', async () => {
    const f = await fixture();
    const unrelated = join(f.base, 'workspace', 'other');
    mkdirSync(unrelated);

    const result = locate(f, { cwd: unrelated });

    expect(result.status).toBe('not-found');
  });

  test('ignores a missing unrelated inventory root when locating the current live root', async () => {
    const f = await fixture();
    const offline = join(f.base, 'workspace', 'offline-sibling');
    await withProjectWriter(f.dataRoot, f.binding, writer => writer.prepare(writer.read()!.revision,
      offline, f.capability, f.scope));

    const result = locate(f);

    expect(result).toMatchObject({ status: 'found', root: f.checkout });
  });

  test('rejects nested registrations that both claim cwd', async () => {
    const f = await fixture();
    const nested = join(f.checkout, 'nested-repo');
    const common = join(nested, '.git');
    mkdirSync(common, { recursive: true });
    const identity = lstatSync(common, { bigint: true });
    const binding: ProjectBinding = { mainRoot: nested, gitCommonDir: common,
      gitCommonIdentity: { dev: String(identity.dev), ino: String(identity.ino) }, gitExecutable: f.binding.gitExecutable };
    await withProjectWriter(f.dataRoot, binding, writer => writer.prepare(null, nested, f.capability, f.scope, consent));
    const cwd = join(nested, 'child'); mkdirSync(cwd);

    const result = locate(f, { cwd });

    expect(result.status).toBe('ambiguous');
  });

  test('rejects a registration stored under a different hash directory', async () => {
    const f = await fixture();
    const wrongId = 'f'.repeat(64);
    const wrongDirectory = join(f.dataRoot, 'projects', wrongId);
    mkdirSync(wrongDirectory, { recursive: true });
    writeFileSync(join(wrongDirectory, 'registration.json'), readFileSync(projectRegistrationPath(f.dataRoot, f.binding)));

    const result = locate(f);

    expect(result.status).toBe('unsafe');
    if (result.status === 'unsafe') expect(result.reason).toMatch(/directory.*identity/i);
  });

  test('bounds the number of registration directories inspected', async () => {
    const f = await fixture();
    for (let index = 0; index < 64; index++) {
      mkdirSync(join(f.dataRoot, 'projects', index.toString(16).padStart(64, '0')));
    }

    const result = locate(f);

    expect(result.status).toBe('unsafe');
    if (result.status === 'unsafe') expect(result.reason).toMatch(/too many/i);
  });

  test.each(['checkout', 'temporary'] as const)('rejects a protected data root inside %s', async kind => {
    const f = await fixture();
    const container = kind === 'checkout' ? f.checkout : f.tempRoot;
    const localAppDataRoot = join(container, 'AppData', 'Local');
    const dataRoot = join(localAppDataRoot, 'detent');
    mkdirSync(dataRoot, { recursive: true });

    const result = locate(f, { localAppDataRoot, dataRoot,
      ...(kind === 'checkout' ? { cwd: join(f.checkout, 'nested', 'directory') } : {}) });

    expect(result).toMatchObject({ status: 'unsafe', reason: expect.stringMatching(/overlaps/i) });
  });
});
