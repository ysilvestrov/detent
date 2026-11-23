import { afterEach, expect, test, vi } from 'vitest';
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { makeContract, type RuntimeSnapshot } from './contract.js';
import { planProtectedGeneration, verifyProtectedGeneration, verifyProtectedRuntime, withProtectedPackageLock, withRuntimeLock, type RuntimeStore } from './store.js';

const root = () => realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-protected-store-')));
function snapshot(version = '1.0.0', code = 'abc'): RuntimeSnapshot {
  const contents = {
    'package.json': Buffer.from(JSON.stringify({ name: '@ysilvestrov/detent', version, type: 'module' })),
    'dist/cli.js': Buffer.from(code),
    'dist/nested/data.json': Buffer.from('{"data":1}'),
    'prompts/review.md': Buffer.from('review'),
    'skills/review/SKILL.md': Buffer.from('skill'),
    'constitution/constitution.md': Buffer.from('rules'),
  };
  return { contract: makeContract(version, contents), contents };
}
function tree(directory: string): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  const walk = (prefix: string) => {
    for (const item of readdirSync(join(directory, prefix), { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) walk(name);
      else files[name] = readFileSync(join(directory, name));
    }
  };
  walk('');
  return files;
}
const registryPath = (base: string) => join(base, 'packages/registry.json');
function afterRegistryTempWrite(base: string, change: (temporary: string) => void) {
  const original = fs.writeFileSync;
  let pending = true;
  vi.spyOn(fs, 'writeFileSync').mockImplementation(((path, ...args) => {
    Reflect.apply(original, fs, [path, ...args]);
    if (pending && String(path).startsWith(`${registryPath(base)}.`)) {
      pending = false;
      change(String(path));
    }
  }) as typeof fs.writeFileSync);
  syncBuiltinESMExports();
}
function duringPostTempCandidateRead(base: string, s: RuntimeSnapshot, change: (temporary: string) => void) {
  afterRegistryTempWrite(base, temporary => {
    const original = fs.readFileSync;
    let pending = true;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
      const bytes = Reflect.apply(original, fs, [path, ...args]);
      if (pending && String(path).startsWith(join(base, 'packages', s.contract.version, s.contract.digest))
        && String(path).endsWith(join('dist', 'cli.js'))) {
        pending = false;
        change(temporary);
      }
      return bytes;
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
  });
}
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });

test('publishes the complete snapshot at its fixed canonical path and reuses its generation', async () => {
  const base = root();
  const s = snapshot();
  expect(verifyProtectedRuntime(base, s.contract)).toBe(null);
  const first = await withProtectedPackageLock(base, store => store.publish(s));
  expect(first.status).toBe('ok');
  const result = (first as { status: 'ok'; value: { generation: string; reused: boolean } }).value;
  expect(result.reused).toBe(false);
  const path = join(base, 'packages', '1.0.0', s.contract.digest, result.generation);
  expect(verifyProtectedRuntime(base, s.contract)).toBe(path);
  expect(realpathSync.native(path)).toBe(path);
  expect(tree(path)).toEqual(s.contents);
  expect(await withProtectedPackageLock(base, store => store.publish(s))).toEqual({ status: 'ok', value: { generation: result.generation, reused: true } });
  expect(JSON.parse(readFileSync(registryPath(base), 'utf8'))).toEqual({ schemaVersion: 1, entries: { [`1.0.0/${s.contract.digest}`]: { generation: result.generation } } });
});

test('retains independent versions and digests in one registry', async () => {
  const base = root();
  const a = snapshot();
  const b = snapshot('2.0.0');
  const c = snapshot('1.0.0', 'other');
  await withProtectedPackageLock(base, store => { store.publish(a); store.publish(b); store.publish(c); });
  expect(tree(verifyProtectedRuntime(base, a.contract) as string)).toEqual(a.contents);
  expect(tree(verifyProtectedRuntime(base, b.contract) as string)).toEqual(b.contents);
  expect(tree(verifyProtectedRuntime(base, c.contract) as string)).toEqual(c.contents);
  expect(Object.keys(JSON.parse(readFileSync(registryPath(base), 'utf8')).entries).sort()).toEqual([`1.0.0/${a.contract.digest}`, `1.0.0/${c.contract.digest}`, `2.0.0/${b.contract.digest}`].sort());
});

test('repairs corrupt bytes in a fresh copy while retaining the damaged generation', async () => {
  const base = root();
  const s = snapshot();
  await withProtectedPackageLock(base, store => store.publish(s));
  const previous = verifyProtectedRuntime(base, s.contract) as string;
  writeFileSync(join(previous, 'dist/cli.js'), 'corrupt');
  expect(() => verifyProtectedRuntime(base, s.contract)).toThrow(/hash/);
  await withProtectedPackageLock(base, store => store.publish(s));
  const current = verifyProtectedRuntime(base, s.contract) as string;
  expect(current).not.toBe(previous);
  expect(tree(current)).toEqual(s.contents);
  expect(readFileSync(join(previous, 'dist/cli.js'), 'utf8')).toBe('corrupt');
});

test('an interrupted registry rename leaves the old snapshot and never selects an incomplete orphan', async () => {
  const base = root();
  const a = snapshot();
  const b = snapshot('2.0.0');
  await withProtectedPackageLock(base, store => store.publish(a));
  const previous = readFileSync(registryPath(base));
  const original = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
    if (destination === registryPath(base)) throw new Error('interrupted registry rename');
    original(source, destination);
  });
  syncBuiltinESMExports();
  await expect(withProtectedPackageLock(base, store => store.publish(b))).rejects.toThrow('interrupted registry rename');
  expect(readFileSync(registryPath(base))).toEqual(previous);
  expect(tree(verifyProtectedRuntime(base, a.contract) as string)).toEqual(a.contents);
  expect(verifyProtectedRuntime(base, b.contract)).toBe(null);
  const generationBase = join(base, 'packages/2.0.0', b.contract.digest);
  const [orphan] = readdirSync(generationBase);
  unlinkSync(join(generationBase, orphan as string, 'dist/cli.js'));
  vi.restoreAllMocks(); syncBuiltinESMExports();
  await withProtectedPackageLock(base, store => store.publish(b));
  expect(verifyProtectedRuntime(base, b.contract)).not.toBe(join(generationBase, orphan as string));
  expect(tree(verifyProtectedRuntime(base, b.contract) as string)).toEqual(b.contents);
  expect(existsSync(join(generationBase, orphan as string))).toBe(true);
});

test('holds the lease through an awaited callback and closes an escaped store', async () => {
  const base = root();
  let saved!: RuntimeStore;
  await expect(withProtectedPackageLock(base, async store => {
    saved = store;
    await Promise.resolve();
    expect(existsSync(join(base, 'locks/packages/owner.json'))).toBe(true);
    return store.publish(snapshot()).reused;
  })).resolves.toEqual({ status: 'ok', value: false });
  expect(() => saved.publish(snapshot())).toThrow(/closed|release/);
  expect(readdirSync(join(base, 'locks'))).toEqual([]);
});

test('rejects a caller supplied root alias in writer and reader', async () => {
  const parent = root();
  const target = root();
  const alias = join(parent, 'alias');
  symlinkSync(target, alias, 'junction');
  await expect(withProtectedPackageLock(alias, store => store.publish(snapshot()))).rejects.toThrow(/canonical|symbolic/);
  expect(() => verifyProtectedRuntime(alias, snapshot().contract)).toThrow(/canonical|symbolic/);
  expect(readdirSync(target)).toEqual([]);
});

test('rejects a linked packages root before touching outside bytes', async () => {
  const base = root();
  const outside = root();
  writeFileSync(join(outside, 'marker'), 'outside');
  symlinkSync(outside, join(base, 'packages'), 'junction');
  await expect(withProtectedPackageLock(base, store => store.publish(snapshot()))).rejects.toThrow(/symbolic/);
  expect(tree(outside)).toEqual({ marker: Buffer.from('outside') });
});

test('rejects a registry alias and preserves its target bytes', async () => {
  const base = root();
  const outside = root();
  writeFileSync(join(outside, 'registry.json'), '{"schemaVersion":1,"entries":{}}');
  mkdirSync(join(base, 'packages'));
  linkSync(join(outside, 'registry.json'), registryPath(base));
  await expect(withProtectedPackageLock(base, store => store.publish(snapshot()))).rejects.toThrow(/hard link/);
  expect(readFileSync(join(outside, 'registry.json'), 'utf8')).toBe('{"schemaVersion":1,"entries":{}}');
});

test('a linked old generation is fatal instead of being treated as repairable corruption', async () => {
  const base = root();
  const s = snapshot();
  await withProtectedPackageLock(base, store => store.publish(s));
  const previous = verifyProtectedRuntime(base, s.contract) as string;
  const bytes = readFileSync(registryPath(base));
  const retained = `${previous}.retained`;
  renameSync(previous, retained);
  symlinkSync(retained, previous, 'junction');
  await expect(withProtectedPackageLock(base, store => store.publish(s))).rejects.toThrow(/symbolic/);
  expect(readFileSync(registryPath(base))).toEqual(bytes);
  expect(tree(retained)).toEqual(s.contents);
  expect(readdirSync(join(previous, '..')).sort()).toEqual([previous.split(sep).at(-1), retained.split(sep).at(-1)].sort());
});

test('hardlinks inside an old inventory are fatal and leave registry and outside bytes unchanged', async () => {
  const base = root();
  const s = snapshot();
  await withProtectedPackageLock(base, store => store.publish(s));
  const previous = verifyProtectedRuntime(base, s.contract) as string;
  const bytes = readFileSync(registryPath(base));
  const outside = root();
  writeFileSync(join(outside, 'cli.js'), 'outside');
  unlinkSync(join(previous, 'dist/cli.js'));
  linkSync(join(outside, 'cli.js'), join(previous, 'dist/cli.js'));
  await expect(withProtectedPackageLock(base, store => store.publish(s))).rejects.toThrow(/hard link/);
  expect(() => verifyProtectedRuntime(base, s.contract)).toThrow(/hard link/);
  expect(readFileSync(registryPath(base))).toEqual(bytes);
  expect(readFileSync(join(outside, 'cli.js'), 'utf8')).toBe('outside');
});

test('a native canonical guard failure on the old generation cannot trigger repair', async () => {
  const base = root();
  const s = snapshot();
  await withProtectedPackageLock(base, store => store.publish(s));
  const previous = verifyProtectedRuntime(base, s.contract) as string;
  const bytes = readFileSync(registryPath(base));
  const original = fs.realpathSync.native;
  vi.spyOn(fs.realpathSync, 'native').mockImplementation(((path, ...args) => {
    const actual = Reflect.apply(original, fs.realpathSync, [path, ...args]);
    return path === previous ? `${actual}.alias` : actual;
  }) as typeof fs.realpathSync.native);
  await expect(withProtectedPackageLock(base, store => store.publish(s))).rejects.toThrow(/canonical/);
  expect(readFileSync(registryPath(base))).toEqual(bytes);
  expect(readdirSync(join(previous, '..'))).toEqual([previous.split(sep).at(-1)]);
});

test('an access error while checking the old generation cannot trigger repair', async () => {
  const base = root();
  const s = snapshot();
  await withProtectedPackageLock(base, store => store.publish(s));
  const previous = verifyProtectedRuntime(base, s.contract) as string;
  const bytes = readFileSync(registryPath(base));
  const original = fs.lstatSync;
  vi.spyOn(fs, 'lstatSync').mockImplementation(((path, ...args) => {
    if (path === previous) throw Object.assign(new Error('fixture access denied'), { code: 'EACCES' });
    return Reflect.apply(original, fs, [path, ...args]);
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  await expect(withProtectedPackageLock(base, store => store.publish(s))).rejects.toThrow('fixture access denied');
  expect(readFileSync(registryPath(base))).toEqual(bytes);
  expect(readdirSync(join(previous, '..'))).toEqual([previous.split(sep).at(-1)]);
});

test('rejects a substituted temporary alias immediately before registry rename', async () => {
  const base = root();
  const a = snapshot();
  const b = snapshot('2.0.0');
  await withProtectedPackageLock(base, store => store.publish(a));
  const bytes = readFileSync(registryPath(base));
  const outside = root();
  writeFileSync(join(outside, 'bytes'), 'outside');
  afterRegistryTempWrite(base, temporary => { unlinkSync(temporary); linkSync(join(outside, 'bytes'), temporary); });
  await expect(withProtectedPackageLock(base, store => store.publish(b))).rejects.toThrow(/hard link/);
  expect(readFileSync(registryPath(base))).toEqual(bytes);
  expect(readFileSync(join(outside, 'bytes'), 'utf8')).toBe('outside');
  expect(verifyProtectedRuntime(base, b.contract)).toBe(null);
});

test('rejects a changed registry snapshot before replacing it', async () => {
  const base = root();
  await withProtectedPackageLock(base, store => store.publish(snapshot()));
  const before = readFileSync(registryPath(base), 'utf8');
  const changed = `${before} `;
  afterRegistryTempWrite(base, () => writeFileSync(registryPath(base), changed));
  await expect(withProtectedPackageLock(base, store => store.publish(snapshot('2.0.0')))).rejects.toThrow(/registry.*changed/);
  expect(readFileSync(registryPath(base), 'utf8')).toBe(changed);
  expect(verifyProtectedRuntime(base, snapshot('2.0.0').contract)).toBe(null);
});

test('rechecks temporary bytes after the post-temp candidate inventory read', async () => {
  const base = root();
  const a = snapshot();
  const b = snapshot('2.0.0');
  await withProtectedPackageLock(base, store => store.publish(a));
  const previous = readFileSync(registryPath(base));
  duringPostTempCandidateRead(base, b, temporary => writeFileSync(temporary, '{"schemaVersion":1,"entries":{}}'));
  await expect(withProtectedPackageLock(base, store => store.publish(b))).rejects.toThrow(/temporary changed/);
  expect(readFileSync(registryPath(base))).toEqual(previous);
  expect(verifyProtectedRuntime(base, b.contract)).toBe(null);
  expect(tree(verifyProtectedRuntime(base, a.contract) as string)).toEqual(a.contents);
});

test('preserves intervening registry bytes changed during the post-temp candidate inventory read', async () => {
  const base = root();
  const a = snapshot();
  const b = snapshot('2.0.0');
  await withProtectedPackageLock(base, store => store.publish(a));
  const intervening = `${readFileSync(registryPath(base), 'utf8')} `;
  duringPostTempCandidateRead(base, b, () => writeFileSync(registryPath(base), intervening));
  await expect(withProtectedPackageLock(base, store => store.publish(b))).rejects.toThrow(/registry changed/);
  expect(readFileSync(registryPath(base), 'utf8')).toBe(intervening);
  expect(verifyProtectedRuntime(base, b.contract)).toBe(null);
  expect(tree(verifyProtectedRuntime(base, a.contract) as string)).toEqual(a.contents);
});

test.each([
  { name: 'hardlink', error: /hard link/, install: (path: string, outside: string) => {
    unlinkSync(path);
    linkSync(outside, path);
  } },
  { name: 'canonical', error: /canonical/, install: (path: string, _outside: string) => {
    const original = fs.realpathSync.native;
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((candidate, ...args) => {
      const actual = Reflect.apply(original, fs.realpathSync, [candidate, ...args]);
      return candidate === path ? `${actual}.alias` : actual;
    }) as typeof fs.realpathSync.native);
  } },
  { name: 'access', error: /fixture later access denied/, install: (path: string, _outside: string) => {
    const original = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((candidate, ...args) => {
      if (candidate === path) throw Object.assign(new Error('fixture later access denied'), { code: 'EACCES' });
      return Reflect.apply(original, fs, [candidate, ...args]);
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
  } },
])('early corrupt bytes cannot hide a later $name guard failure in the registered generation', async ({ install, error }) => {
  const base = root();
  const s = snapshot();
  await withProtectedPackageLock(base, store => store.publish(s));
  const previous = verifyProtectedRuntime(base, s.contract) as string;
  const beforeRegistry = readFileSync(registryPath(base));
  const generations = readdirSync(join(previous, '..'));
  const outside = join(root(), 'data.json');
  writeFileSync(outside, 'outside');
  writeFileSync(join(previous, 'dist/cli.js'), 'early corruption');
  install(join(previous, 'dist/nested/data.json'), outside);
  await expect(withProtectedPackageLock(base, store => store.publish(s))).rejects.toThrow(error);
  expect(readFileSync(registryPath(base))).toEqual(beforeRegistry);
  expect(readFileSync(outside, 'utf8')).toBe('outside');
  expect(readdirSync(join(previous, '..'))).toEqual(generations);
  expect(readFileSync(join(previous, 'dist/cli.js'), 'utf8')).toBe('early corruption');
});

test('rejects ownership loss before publishing the registry', async () => {
  const base = root();
  await withProtectedPackageLock(base, store => store.publish(snapshot()));
  const before = readFileSync(registryPath(base));
  const path = join(base, 'locks/packages/owner.json');
  let foreign = '';
  afterRegistryTempWrite(base, () => {
    const owner = JSON.parse(readFileSync(path, 'utf8'));
    foreign = JSON.stringify({ ...owner, token: '4c13c142-e133-4c65-8d14-e12b819de782' });
    writeFileSync(path, foreign);
  });
  await expect(withProtectedPackageLock(base, store => store.publish(snapshot('2.0.0')))).rejects.toThrow(/ownership/);
  expect(readFileSync(registryPath(base))).toEqual(before);
  expect(readFileSync(path, 'utf8')).toBe(foreign);
});

const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const generationPath = (base: string, s: RuntimeSnapshot, generation: string): string =>
  join(base, 'packages', s.contract.version, s.contract.digest, generation);

test('plans the first generation without creating a missing data root', () => {
  const parent = root();
  const base = join(parent, 'missing', 'data');
  expect(planProtectedGeneration(base, snapshot().contract)).toEqual({
    kind: 'publish', previousGeneration: null, generation: expect.stringMatching(UUID_V4),
  });
  expect(readdirSync(parent)).toEqual([]);
});

test('publishes exactly the generation planned without writes and then reuses it', async () => {
  const base = root();
  const s = snapshot();
  const plan = planProtectedGeneration(base, s.contract);
  expect(plan).toEqual({ kind: 'publish', previousGeneration: null, generation: expect.stringMatching(UUID_V4) });
  expect(readdirSync(base)).toEqual([]);
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, plan))).resolves.toEqual({
    status: 'ok', value: { generation: plan.generation, reused: false },
  });
  const path = generationPath(base, s, plan.generation);
  expect(verifyProtectedGeneration(base, s.contract, plan.generation)).toBe(path);
  expect(tree(path)).toEqual(s.contents);
  const reuse = planProtectedGeneration(base, s.contract);
  expect(reuse).toEqual({ kind: 'reuse', previousGeneration: plan.generation, generation: plan.generation });
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, reuse))).resolves.toEqual({
    status: 'ok', value: { generation: plan.generation, reused: true },
  });
  expect(readdirSync(join(path, '..'))).toEqual([plan.generation]);
});

test('does not overwrite or adopt an occupied candidate', async () => {
  const base = root();
  const s = snapshot();
  const plan = planProtectedGeneration(base, s.contract);
  const path = generationPath(base, s, plan.generation);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'marker'), 'foreign');
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, plan))).rejects.toThrow(/candidate.*exists/i);
  expect(tree(path)).toEqual({ marker: Buffer.from('foreign') });
  expect(readdirSync(join(path, '..'))).toEqual([plan.generation]);
  expect(verifyProtectedRuntime(base, s.contract)).toBe(null);
});

test('requires exclusive creation even when a candidate was absent at the preceding guard', async () => {
  const base = root();
  const s = snapshot();
  const plan = planProtectedGeneration(base, s.contract);
  const path = generationPath(base, s, plan.generation);
  const original = fs.mkdirSync;
  vi.spyOn(fs, 'mkdirSync').mockImplementation(((candidate, options) => {
    if (candidate === path) original(path);
    return Reflect.apply(original, fs, [candidate, options]);
  }) as typeof fs.mkdirSync);
  syncBuiltinESMExports();
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, plan))).rejects.toThrow(/EEXIST/);
  expect(tree(path)).toEqual({});
  expect(verifyProtectedRuntime(base, s.contract)).toBe(null);
});

test('conflicts when another writer selects a generation for the same pin', async () => {
  const base = root();
  const s = snapshot();
  const plan = planProtectedGeneration(base, s.contract);
  await withProtectedPackageLock(base, store => store.publish(s));
  const previous = readFileSync(registryPath(base));
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, plan))).rejects.toThrow(/selected generation changed/i);
  expect(readFileSync(registryPath(base))).toEqual(previous);
  expect(existsSync(generationPath(base, s, plan.generation))).toBe(false);
});

test('requires a fresh plan when the old generation becomes healthy after planning repair', async () => {
  const base = root();
  const s = snapshot();
  await withProtectedPackageLock(base, store => store.publish(s));
  const old = verifyProtectedRuntime(base, s.contract) as string;
  const file = join(old, 'dist', 'cli.js');
  writeFileSync(file, 'damaged');
  const repair = planProtectedGeneration(base, s.contract);
  expect(repair).toEqual({ kind: 'publish', previousGeneration: old.split(sep).at(-1), generation: expect.stringMatching(UUID_V4) });
  writeFileSync(file, s.contents['dist/cli.js'] as Buffer);
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, repair))).rejects.toThrow(/no longer needs repair/i);
  expect(verifyProtectedRuntime(base, s.contract)).toBe(old);
  expect(existsSync(generationPath(base, s, repair.generation))).toBe(false);
});

test('requires a fresh plan when the selected generation becomes corrupt after planning reuse', async () => {
  const base = root();
  const s = snapshot();
  await withProtectedPackageLock(base, store => store.publish(s));
  const plan = planProtectedGeneration(base, s.contract);
  const path = generationPath(base, s, plan.generation);
  const previous = readFileSync(registryPath(base));
  writeFileSync(join(path, 'dist', 'cli.js'), 'damaged');
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, plan))).rejects.toThrow(/requires repair/i);
  expect(readFileSync(registryPath(base))).toEqual(previous);
  expect(readdirSync(join(path, '..'))).toEqual([plan.generation]);
});

test('repairs at the planned generation and verifies old pinned copies independently of the registry', async () => {
  const base = root();
  const s = snapshot();
  const other = snapshot('2.0.0');
  const initial = planProtectedGeneration(base, s.contract);
  await withProtectedPackageLock(base, store => store.publishPlanned(s, initial));
  const oldPath = generationPath(base, s, initial.generation);
  const oldFile = join(oldPath, 'dist', 'cli.js');
  writeFileSync(oldFile, 'damaged');
  const repair = planProtectedGeneration(base, s.contract);
  const otherPin = planProtectedGeneration(base, other.contract);
  await withProtectedPackageLock(base, store => store.publishPlanned(other, otherPin));
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, repair))).resolves.toEqual({
    status: 'ok', value: { generation: repair.generation, reused: false },
  });
  const newPath = generationPath(base, s, repair.generation);
  expect(verifyProtectedRuntime(base, s.contract)).toBe(newPath);
  expect(verifyProtectedGeneration(base, s.contract, repair.generation)).toBe(newPath);
  writeFileSync(oldFile, s.contents['dist/cli.js'] as Buffer);
  expect(verifyProtectedGeneration(base, s.contract, initial.generation)).toBe(oldPath);
  writeFileSync(oldFile, 'damaged again');
  expect(verifyProtectedRuntime(base, s.contract)).toBe(newPath);
  expect(() => verifyProtectedGeneration(base, s.contract, initial.generation)).toThrow(/digest/i);
  unlinkSync(registryPath(base));
  expect(verifyProtectedGeneration(base, other.contract, otherPin.generation)).toBe(generationPath(base, other, otherPin.generation));
});

test('rejects extra files during exact verification', async () => {
  const base = root();
  const s = snapshot();
  const plan = planProtectedGeneration(base, s.contract);
  await withProtectedPackageLock(base, store => store.publishPlanned(s, plan));
  const path = generationPath(base, s, plan.generation);
  writeFileSync(join(path, 'dist', 'extra.js'), 'extra');
  expect(() => verifyProtectedGeneration(base, s.contract, plan.generation)).toThrow(/digest/i);
});

test('exact verification checks later inventory paths even after an earlier file changes', async () => {
  const base = root();
  const s = snapshot();
  const plan = planProtectedGeneration(base, s.contract);
  await withProtectedPackageLock(base, store => store.publishPlanned(s, plan));
  const path = generationPath(base, s, plan.generation);
  const outside = join(root(), 'extra');
  writeFileSync(outside, 'outside');
  writeFileSync(join(path, 'dist', 'cli.js'), 'damaged');
  linkSync(outside, join(path, 'skills', 'extra'));
  expect(() => verifyProtectedGeneration(base, s.contract, plan.generation)).toThrow(/hard link/i);
});

test('exact verification requires the executable entrypoint', async () => {
  const base = root();
  const s = snapshot();
  const plan = planProtectedGeneration(base, s.contract);
  await withProtectedPackageLock(base, store => store.publishPlanned(s, plan));
  unlinkSync(join(generationPath(base, s, plan.generation), 'dist', 'cli.js'));
  expect(() => verifyProtectedGeneration(base, s.contract, plan.generation)).toThrow(/requires.*dist\/cli\.js/i);
});

test('exact verification rejects a different package version even when its bytes match the digest', async () => {
  const base = root();
  const s = snapshot();
  const contents = { ...s.contents, 'package.json': Buffer.from('{"name":"@ysilvestrov/detent","version":"2.0.0"}') };
  const contract = makeContract('1.0.0', contents);
  const current = await withProtectedPackageLock(base, store => store.publish({ contents, contract }).generation);
  expect(current).toEqual({ status: 'ok', value: expect.stringMatching(UUID_V4) });
  const generation = (current as { status: 'ok'; value: string }).value;
  expect(() => verifyProtectedGeneration(base, contract, generation)).toThrow(/package identity/i);
});

test('rejects malformed generation identifiers before accessing paths or writing a candidate', async () => {
  const base = root();
  const s = snapshot();
  const plan = { kind: 'publish', previousGeneration: null, generation: '../invalid' } as const;
  expect(() => verifyProtectedGeneration(base, s.contract, plan.generation)).toThrow(/invalid.*generation/i);
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, plan))).rejects.toThrow(/invalid.*generation/i);
  expect(readdirSync(base)).toEqual(['locks']);
});

test('rejects a non-version package pin before looking for its directory', () => {
  const base = join(root(), 'missing');
  const identity = { version: 'latest', digest: 'a'.repeat(64) };
  const generation = '11111111-1111-4111-8111-111111111111';
  expect(() => verifyProtectedGeneration(base, identity, generation)).toThrow(/invalid.*identity/i);
});

test('cannot republish at a missing registry-selected UUID', async () => {
  const base = root();
  const s = snapshot();
  const old = '11111111-1111-4111-8111-111111111111';
  mkdirSync(join(base, 'packages'));
  writeFileSync(registryPath(base), JSON.stringify({ schemaVersion: 1, entries: { [`${s.contract.version}/${s.contract.digest}`]: { generation: old } } }));
  const before = readFileSync(registryPath(base));
  const plan = { kind: 'publish', previousGeneration: old, generation: old } as const;
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, plan))).rejects.toThrow(/invalid.*generation plan/i);
  expect(readFileSync(registryPath(base))).toEqual(before);
  expect(existsSync(generationPath(base, s, old))).toBe(false);
});

test('rejects a missing data root under an aliased ancestor', () => {
  const parent = root();
  const outside = root();
  const alias = join(parent, 'alias');
  symlinkSync(outside, alias, 'junction');
  expect(() => planProtectedGeneration(join(alias, 'missing'), snapshot().contract)).toThrow(/canonical|symbolic/i);
  expect(readdirSync(outside)).toEqual([]);
});

test('an access error while looking for a data root is not interpreted as absence', () => {
  const base = join(root(), 'missing');
  const original = fs.lstatSync;
  vi.spyOn(fs, 'lstatSync').mockImplementation(((candidate, ...args) => {
    if (candidate === base) throw Object.assign(new Error('fixture data root access denied'), { code: 'EACCES' });
    return Reflect.apply(original, fs, [candidate, ...args]);
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  expect(() => planProtectedGeneration(base, snapshot().contract)).toThrow('fixture data root access denied');
});

test('rejects a candidate alias that appears after a plan', async () => {
  const base = root();
  const s = snapshot();
  const plan = planProtectedGeneration(base, s.contract);
  const path = generationPath(base, s, plan.generation);
  const outside = root();
  mkdirSync(join(path, '..'), { recursive: true });
  symlinkSync(outside, path, 'junction');
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, plan))).rejects.toThrow(/symbolic/i);
  expect(verifyProtectedRuntime(base, s.contract)).toBe(null);
  expect(readdirSync(outside)).toEqual([]);
});

test('rejects an access failure introduced in the selected copy after planning', async () => {
  const base = root();
  const s = snapshot();
  await withProtectedPackageLock(base, store => store.publish(s));
  const plan = planProtectedGeneration(base, s.contract);
  const old = generationPath(base, s, plan.generation);
  const before = readFileSync(registryPath(base));
  const original = fs.lstatSync;
  vi.spyOn(fs, 'lstatSync').mockImplementation(((candidate, ...args) => {
    if (candidate === old) throw Object.assign(new Error('fixture selected access denied'), { code: 'EACCES' });
    return Reflect.apply(original, fs, [candidate, ...args]);
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, plan))).rejects.toThrow('fixture selected access denied');
  expect(readFileSync(registryPath(base))).toEqual(before);
  expect(readdirSync(join(old, '..'))).toEqual([plan.generation]);
});

test('retains the registry byte check during planned publication', async () => {
  const base = root();
  const s = snapshot();
  await withProtectedPackageLock(base, store => store.publish(snapshot('2.0.0')));
  const plan = planProtectedGeneration(base, s.contract);
  const intervening = `${readFileSync(registryPath(base), 'utf8')} `;
  duringPostTempCandidateRead(base, s, () => writeFileSync(registryPath(base), intervening));
  await expect(withProtectedPackageLock(base, store => store.publishPlanned(s, plan))).rejects.toThrow(/registry changed/i);
  expect(readFileSync(registryPath(base), 'utf8')).toBe(intervening);
  expect(verifyProtectedRuntime(base, s.contract)).toBe(null);
});

test('manual project lock exposes only its original publication method', () => {
  expect(withRuntimeLock(root(), store => Object.keys(store))).toEqual(['publish']);
});
