import { afterEach, expect, test, vi } from 'vitest';
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { makeContract, type RuntimeSnapshot } from './contract.js';
import { verifyProtectedRuntime, withProtectedPackageLock, type RuntimeStore } from './store.js';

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
