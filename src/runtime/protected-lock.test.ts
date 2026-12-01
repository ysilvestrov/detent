import { afterEach, expect, test, vi } from 'vitest';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { protectedPath, withProtectedLock, type Locked, type WriterLease } from './protected-lock.js';

const root = () => realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-protected-lock-')));
const packages = { kind: 'packages' } as const;
const token = '4c13c142-e133-4c65-8d14-e12b819de782';
const token2 = '3c13c142-e133-4c65-8d14-e12b819de782';
const ownerPath = (base: string) => join(base, 'locks/packages/owner.json');
function putOwner(base: string, text: string, slot = 'packages') {
  mkdirSync(join(base, 'locks', slot), { recursive: true });
  writeFileSync(join(base, 'locks', slot, 'owner.json'), text);
}
const owner = (pid = process.pid, state = 'held', uuid = token) => JSON.stringify({ pid, token: uuid, state });
const pidResponses = {
  live: () => true as const,
  unknown: () => { throw Object.assign(new Error('unknown PID'), { code: 'EPERM' }); },
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
afterEach(() => vi.useRealTimers());

// These wrappers execute the real filesystem calls and force a single handoff boundary.
function afterSlotEnumeration(base: string, change: () => void) {
  const original = fs.readdirSync;
  let pending = true;
  vi.spyOn(fs, 'readdirSync').mockImplementation(((path, ...args) => {
    const names = Reflect.apply(original, fs, [path, ...args]);
    if (pending && path === join(base, 'locks/packages')) { pending = false; change(); }
    return names;
  }) as typeof fs.readdirSync);
  syncBuiltinESMExports();
}
function retireFixtureSlot(base: string) {
  const retired = join(base, 'retired');
  fs.renameSync(join(base, 'locks/packages'), retired);
  fs.unlinkSync(join(retired, 'owner.json'));
  fs.rmdirSync(retired);
}
function collideAfterTurnover(base: string, code: string) {
  const original = fs.renameSync;
  let pending = true;
  vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
    if (pending && destination === join(base, 'locks/packages')) {
      pending = false;
      putOwner(base, owner());
      retireFixtureSlot(base);
      throw Object.assign(new Error('claim collision'), { code });
    }
    original(source, destination);
  });
  syncBuiltinESMExports();
}
function occupyAfterStagingWrite(base: string) {
  const original = fs.writeFileSync;
  let pending = true;
  vi.spyOn(fs, 'writeFileSync').mockImplementation(((path, ...args) => {
    Reflect.apply(original, fs, [path, ...args]);
    if (pending && String(path).includes('.claim-')) {
      pending = false;
      putOwner(base, owner());
    }
  }) as typeof fs.writeFileSync);
  syncBuiltinESMExports();
}
function observePublications(base: string): string[] {
  const original = fs.renameSync;
  const attempts: string[] = [];
  vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
    if (destination === join(base, 'locks/packages')) attempts.push(String(source));
    original(source, destination);
  });
  syncBuiltinESMExports();
  return attempts;
}

test.each([
  { kind: 'empty', replace: (base: string) => mkdirSync(join(base, 'locks/packages')),
    members: [], expected: { error: 'invalid protected lock; verified repair required' } },
  { kind: 'held', replace: (base: string) => putOwner(base, owner(process.pid, 'held', token2)),
    members: ['owner.json'], expected: { value: { status: 'busy' } } },
])('restarts after an identity change to a persistent $kind slot at the last pre-claim scan', async ({ replace, members, expected }) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  const base = root();
  occupyAfterStagingWrite(base);
  afterSlotEnumeration(base, () => {
    fs.renameSync(join(base, 'locks/packages'), join(base, 'previous-slot'));
    replace(base);
  });
  const publications = observePublications(base);
  const entered: string[] = [];
  const result = withProtectedLock(base, packages, () => { entered.push('entered'); })
    .then(value => ({ value }), error => ({ error: (error as Error).message }));
  await vi.advanceTimersByTimeAsync(5000);
  const observed = await result;
  expect(publications).toEqual([]);
  expect(observed).toEqual(expected);
  expect(entered).toEqual([]);
  expect(readFileSync(join(base, 'previous-slot/owner.json'), 'utf8')).toBe(owner());
  expect(readdirSync(join(base, 'locks/packages'))).toEqual(members);
});

test('retries a released slot disappearing after enumeration before its owner read', async () => {
  const base = root();
  putOwner(base, owner());
  afterSlotEnumeration(base, () => { retireFixtureSlot(base); });
  expect(await withProtectedLock(base, packages, () => 'handoff')).toEqual({ status: 'ok', value: 'handoff' });
  expect(readdirSync(join(base, 'locks'))).toEqual([]);
});

test('reconciles a replacement slot identity and preserves its held owner', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  const base = root();
  putOwner(base, owner());
  afterSlotEnumeration(base, () => {
    retireFixtureSlot(base);
    putOwner(base, owner(process.pid, 'held', token2));
  });
  const entered: string[] = [];
  const result = withProtectedLock(base, packages, () => { entered.push('entered'); });
  await vi.advanceTimersByTimeAsync(5000);
  expect(await result).toEqual({ status: 'busy' });
  expect(entered).toEqual([]);
  expect(readFileSync(ownerPath(base), 'utf8')).toBe(owner(process.pid, 'held', token2));
});

test('rejects a stable empty replacement after reconciling a retired slot', async () => {
  const base = root();
  putOwner(base, owner());
  afterSlotEnumeration(base, () => {
    retireFixtureSlot(base);
    mkdirSync(join(base, 'locks/packages'));
  });
  await expect(withProtectedLock(base, packages, () => 'unreachable')).rejects.toThrow(/repair/);
  expect(readdirSync(join(base, 'locks/packages'))).toEqual([]);
});

test('propagates a snapshot access failure instead of treating it as a released slot', async () => {
  const base = root();
  putOwner(base, owner());
  afterSlotEnumeration(base, () => { throw Object.assign(new Error('snapshot access denied'), { code: 'EACCES' }); });
  await expect(withProtectedLock(base, packages, () => 'unreachable')).rejects.toThrow('snapshot access denied');
  expect(readFileSync(ownerPath(base), 'utf8')).toBe(owner());
});

test.each(['EEXIST', 'ENOTEMPTY'])('retries definite %s after a competing claim and release finish', async code => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  const base = root();
  collideAfterTurnover(base, code);
  const result = withProtectedLock(base, packages, () => 'after turnover')
    .then(value => ({ value }), error => ({ error: (error as Error).message }));
  await vi.advanceTimersByTimeAsync(50);
  expect(await result).toEqual({ value: { status: 'ok', value: 'after turnover' } });
  expect(readdirSync(join(base, 'locks'))).toEqual([]);
});

test.each(['EPERM', 'EACCES'])('preserves ambiguous %s when contention cannot be proven', async code => {
  const base = root();
  collideAfterTurnover(base, code);
  await expect(withProtectedLock(base, packages, () => 'unreachable')).rejects.toThrow('claim collision');
  expect(readdirSync(join(base, 'locks'))).toEqual([]);
});

test('skips the callback when final ownership validation reaches the deadline', async () => {
  const base = root();
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  afterSlotEnumeration(base, () => { now = 5000; });
  const entered: string[] = [];
  expect(await withProtectedLock(base, packages, () => { entered.push('entered'); })).toEqual({ status: 'busy' });
  expect(entered).toEqual([]);
  expect(readdirSync(join(base, 'locks'))).toEqual([]);
});

test('requires repair for a cyclic abandoned successor chain while retaining all records', async () => {
  const base = root();
  putOwner(base, owner(process.pid, 'abandoned'));
  putOwner(base, owner(process.pid, 'abandoned', token2), `packages.after-${token}`);
  putOwner(base, owner(process.pid, 'abandoned'), `packages.after-${token2}`);
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => { now += 1000; return now; });
  await expect(withProtectedLock(base, packages, () => 'unreachable')).rejects.toThrow(/repair/);
  expect(readFileSync(ownerPath(base), 'utf8')).toBe(owner(process.pid, 'abandoned'));
  expect(readFileSync(join(base, `locks/packages.after-${token}/owner.json`), 'utf8')).toBe(owner(process.pid, 'abandoned', token2));
  expect(readFileSync(join(base, `locks/packages.after-${token2}/owner.json`), 'utf8')).toBe(owner(process.pid, 'abandoned'));
});

test('holds an awaited callback beyond the exact monotonic acquisition deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  const base = root();
  const finish = deferred<string>();
  const first = withProtectedLock(base, packages, () => finish.promise);
  const entered: string[] = [];
  const second = withProtectedLock(base, packages, () => { entered.push('second'); });
  let settled = false;
  void second.then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(4999);
  expect(settled).toBe(false);
  expect(entered).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(await second).toEqual({ status: 'busy' });
  expect(entered).toEqual([]);
  finish.resolve('finished');
  expect(await first).toEqual({ status: 'ok', value: 'finished' });
  expect(readdirSync(join(base, 'locks'))).toEqual([]);
});

test('different project locks and packages remain independent', async () => {
  const base = root();
  const finish = deferred<void>();
  const first = withProtectedLock(base, { kind: 'project', projectId: 'a'.repeat(64) }, () => finish.promise);
  expect(await withProtectedLock(base, { kind: 'project', projectId: 'b'.repeat(64) }, () => 'project')).toEqual({ status: 'ok', value: 'project' });
  expect(await withProtectedLock(base, packages, () => 'packages')).toEqual({ status: 'ok', value: 'packages' });
  finish.resolve();
  expect(await first).toEqual({ status: 'ok', value: undefined });
});

test('closes a captured lease after resolution and rejection and admits a later writer', async () => {
  const base = root();
  const leases: WriterLease[] = [];
  await withProtectedLock(base, packages, lease => { leases.push(lease); lease.assertOwned(); });
  await expect(withProtectedLock(base, packages, lease => { leases.push(lease); throw new Error('callback failed'); })).rejects.toThrow('callback failed');
  expect(() => leases[0]!.assertOwned()).toThrow(/lease.*closed/);
  expect(() => leases[1]!.assertOwned()).toThrow(/lease.*closed/);
  expect(await withProtectedLock(base, packages, () => 7)).toEqual({ status: 'ok', value: 7 });
});

test.each(['live', 'unknown'] as const)('never reclaims %s held owner regardless of age or token', async kind => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  const base = root();
  putOwner(base, owner());
  utimesSync(ownerPath(base), 0, 0);
  vi.spyOn(process, 'kill').mockImplementation(pidResponses[kind]);
  const entered: string[] = [];
  const result = withProtectedLock(base, packages, () => { entered.push('entered'); });
  await vi.advanceTimersByTimeAsync(5000);
  expect(await result).toEqual({ status: 'busy' });
  expect(entered).toEqual([]);
  expect(readFileSync(ownerPath(base), 'utf8')).toBe(owner());
});

test('preserves a foreign owner written during the callback', async () => {
  const base = root();
  await expect(withProtectedLock(base, packages, lease => {
    writeFileSync(ownerPath(base), owner(process.pid, 'held', token2));
    expect(() => lease.assertOwned()).toThrow(/ownership/);
  })).rejects.toThrow(/ownership/);
  expect(readFileSync(ownerPath(base), 'utf8')).toBe(owner(process.pid, 'held', token2));
});

test('rechecks the exact held owner after ESRCH before persisting abandonment', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  const base = root();
  putOwner(base, owner());
  const replacement = owner(process.pid, 'held', token2);
  vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    writeFileSync(ownerPath(base), replacement);
    throw Object.assign(new Error('dead'), { code: 'ESRCH' });
  }).mockReturnValue(true);
  const entered: string[] = [];
  const result = withProtectedLock(base, packages, () => { entered.push('entered'); });
  await vi.advanceTimersByTimeAsync(5000);
  expect(await result).toEqual({ status: 'busy' });
  expect(entered).toEqual([]);
  expect(readFileSync(ownerPath(base), 'utf8')).toBe(replacement);
  expect(readdirSync(join(base, 'locks'))).toEqual(['packages']);
});

test('re-observes a dead held owner after transient Windows EPERM while the competing recovery publishes abandonment', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] });
  const base = root();
  const deadPid = 2147483000;
  const held = owner(deadPid, 'held');
  const abandoned = owner(deadPid, 'abandoned');
  putOwner(base, held);
  vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    throw Object.assign(new Error('dead fixture owner'), { code: 'ESRCH' });
  });
  const originalRename = fs.renameSync;
  let intercepted = false;
  vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
    if (!intercepted && destination === ownerPath(base) && String(source).includes('.abandon-')) {
      intercepted = true;
      setTimeout(() => writeFileSync(ownerPath(base), abandoned), 20);
      throw Object.assign(new Error('destination replacement is temporarily denied'), { code: 'EPERM' });
    }
    originalRename(source, destination);
  });
  syncBuiltinESMExports();

  const entered: string[] = [];
  const task = withProtectedLock(base, packages, () => {
    entered.push(readFileSync(ownerPath(base), 'utf8'));
    return 'recovered';
  }).then(value => ({ value }), error => ({ error: (error as Error).message }));
  await vi.advanceTimersByTimeAsync(50);

  expect(intercepted).toBe(true);
  expect(await task).toEqual({ value: { status: 'ok', value: 'recovered' } });
  expect(entered).toEqual([abandoned]);
  expect(readFileSync(ownerPath(base), 'utf8')).toBe(abandoned);
  expect(readdirSync(join(base, 'locks'))).toEqual(['packages']);
});

test('counts setup time toward the initial acquisition deadline', async () => {
  const base = root();
  const entered: string[] = [];
  vi.spyOn(performance, 'now').mockReturnValueOnce(10).mockReturnValue(5010);
  expect(await withProtectedLock(base, packages, () => { entered.push('entered'); })).toEqual({ status: 'busy' });
  expect(entered).toEqual([]);
  expect(readdirSync(join(base, 'locks'))).toEqual([]);
});

test.each(['', '{', '{}', owner(0), owner(process.pid, 'unknown'), JSON.stringify({ pid: process.pid, token, state: 'held', extra: 1 })])('rejects malformed owner requiring repair: %j', async text => {
  const base = root();
  putOwner(base, text);
  await expect(withProtectedLock(base, packages, () => 'unreachable')).rejects.toThrow(/repair/);
  expect(readFileSync(ownerPath(base), 'utf8')).toBe(text);
});

test('rejects an empty published slot instead of replacing it', async () => {
  const base = root();
  mkdirSync(join(base, 'locks/packages'), { recursive: true });
  await expect(withProtectedLock(base, packages, () => 'unreachable')).rejects.toThrow(/repair/);
  expect(readdirSync(join(base, 'locks/packages'))).toEqual([]);
});

test('rejects extraneous members of a published slot', async () => {
  const base = root();
  putOwner(base, owner());
  writeFileSync(join(base, 'locks/packages/foreign'), 'untouched');
  await expect(withProtectedLock(base, packages, () => 'unreachable')).rejects.toThrow(/repair/);
  expect(readFileSync(join(base, 'locks/packages/foreign'), 'utf8')).toBe('untouched');
  expect(readFileSync(ownerPath(base), 'utf8')).toBe(owner());
});

test('rejects hardlinked owner files and preserves their bytes', async () => {
  const base = root();
  const source = join(base, 'source');
  writeFileSync(source, owner());
  mkdirSync(join(base, 'locks/packages'), { recursive: true });
  linkSync(source, ownerPath(base));
  await expect(withProtectedLock(base, packages, () => 'unreachable')).rejects.toThrow(/hard link/);
  expect(readFileSync(source, 'utf8')).toBe(owner());
});

test('rejects a junction root alias and linked ancestors without touching their target', async () => {
  const base = root();
  const outside = root();
  const alias = join(base, 'alias');
  symlinkSync(outside, alias, 'junction');
  await expect(withProtectedLock(alias, packages, () => 'unreachable')).rejects.toThrow(/canonical|symbolic link/);
  symlinkSync(outside, join(base, 'locks'), 'junction');
  await expect(withProtectedLock(base, packages, () => 'unreachable')).rejects.toThrow(/symbolic link/);
  expect(readdirSync(outside)).toEqual([]);
});

test('rejects a junction in the owner path without touching its target', async () => {
  const base = root();
  const source = root();
  writeFileSync(join(source, 'foreign.json'), owner());
  mkdirSync(join(base, 'locks/packages'), { recursive: true });
  symlinkSync(source, ownerPath(base), 'junction');
  await expect(withProtectedLock(base, packages, () => 'unreachable')).rejects.toThrow(/symbolic link/);
  expect(readFileSync(join(source, 'foreign.json'), 'utf8')).toBe(owner());
});

test.each(['../outside', '/absolute', 'C:\\outside', 'x:y', 'x/../y', 'x//y', 'CON', 'nul.txt', 'x.', 'x ', 'x\\y', ''])('rejects unsafe relative path %j', value => {
  expect(() => protectedPath(root(), value)).toThrow(/unsafe.*path/);
});

test.each(['', 'a'.repeat(63), 'A'.repeat(64), '../escape', 'g'.repeat(64)])('rejects invalid project identity %j', async projectId => {
  await expect(withProtectedLock(root(), { kind: 'project', projectId }, () => 1)).rejects.toThrow(/projectId/);
});

test('follows terminal abandoned owners without rechecking reused PIDs and uses original-base successors', async () => {
  const base = root();
  putOwner(base, owner(process.pid, 'abandoned'));
  putOwner(base, owner(process.pid, 'abandoned', token2), `packages.after-${token}`);
  let observed: string[] = [];
  expect(await withProtectedLock(base, packages, () => {
    observed = readdirSync(join(base, 'locks')).filter(name => name.startsWith('packages'));
  })).toEqual({ status: 'ok', value: undefined });
  expect(observed.sort()).toEqual(['packages', `packages.after-${token2}`, `packages.after-${token}`].sort());
  expect(readdirSync(join(base, 'locks')).sort()).toEqual(['packages', `packages.after-${token}`].sort());
});

function fixture() {
  const directory = root();
  const require = createRequire(import.meta.url);
  const compiler = join(dirname(require.resolve('typescript/package.json')), 'bin/tsc');
  execFileSync(process.execPath, [compiler, '--ignoreConfig', '--target', 'es2023', '--module', 'nodenext',
    '--skipLibCheck', '--types', 'node', '--rootDir', fileURLToPath(new URL('.', import.meta.url)),
    '--outDir', directory, fileURLToPath(new URL('./protected-lock.ts', import.meta.url))]);
  writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
  writeFileSync(join(directory, 'child.mjs'), `
    import { openSync, closeSync, unlinkSync } from 'node:fs';
    import { join } from 'node:path';
    import { withProtectedLock } from ${JSON.stringify(pathToFileURL(join(directory, 'protected-lock.js')).href)};
    const [root, mode] = process.argv.slice(2);
    process.send({event:'ready'});
    await new Promise(resolve => process.once('message', resolve));
    const result = await withProtectedLock(root, {kind:'packages'}, async () => {
      const canary = join(root, 'canary');
      const fd = openSync(canary, 'wx'); closeSync(fd);
      process.send({event:'entered'});
      await new Promise(resolve => process.once('message', resolve));
      unlinkSync(canary);
      return mode;
    });
    process.send({event:'result', result});
    process.disconnect();
  `);
  return join(directory, 'child.mjs');
}
interface FixtureMessage { event: string; result?: Locked<string> }
const children: ChildProcess[] = [];
const messages = new WeakMap<ChildProcess, () => Promise<FixtureMessage>>();
afterEach(() => { children.splice(0).forEach(child => child.kill()); });
function nextMessage(child: ChildProcess) { return messages.get(child)!(); }
function child(file: string, base: string, mode: string) {
  const process = fork(file, [base, mode], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  children.push(process);
  const queue: FixtureMessage[] = [];
  let pending: { resolve: (value: FixtureMessage) => void; reject: (error: Error) => void } | undefined;
  let terminal: Error | undefined;
  const ended = (error: Error): void => {
    terminal ??= error;
    const waiting = pending;
    pending = undefined;
    waiting?.reject(terminal);
  };
  process.on('message', message => {
    if (pending) { const waiting = pending; pending = undefined; waiting.resolve(message as FixtureMessage); }
    else queue.push(message as FixtureMessage);
  });
  process.on('error', ended);
  process.on('exit', (code, signal) => ended(new Error(`fixture exited before message: ${code}/${signal}`)));
  messages.set(process, () => {
    if (queue.length) return Promise.resolve(queue.shift()!);
    if (terminal) return Promise.reject(terminal);
    return new Promise((resolve, reject) => { pending = { resolve, reject }; });
  });
  return process;
}

test('drains buffered child messages and then delivers its retained exit error to a late reader', async () => {
  const base = root();
  const file = join(base, 'buffered-child.cjs');
  writeFileSync(file, "process.send({ event: 'buffered' }, () => process.disconnect());");
  const exited = child(file, base, 'buffered');
  await once(exited, 'close');
  expect(await nextMessage(exited)).toEqual({ event: 'buffered' });
  const lateRead = nextMessage(exited);
  const nextTurn = new Promise<string>(resolve => setImmediate(() => resolve('still waiting')));
  await expect(Promise.race([lateRead, nextTurn])).rejects.toThrow(/fixture exited before message/i);
});

test('recovers a killed owner with two real competing processes and no callback overlap', async () => {
  const file = fixture();
  const base = root();
  const original = child(file, base, 'original');
  expect(await nextMessage(original)).toEqual({ event: 'ready' });
  const originalEntered = nextMessage(original);
  original.send('start');
  expect(await originalEntered).toEqual({ event: 'entered' });
  const recorded = JSON.parse(readFileSync(ownerPath(base), 'utf8')) as { pid: number; token: string; state: string };
  // The crashed callback leaves its canary; remove that single known fixture file in the parent.
  const exited = once(original, 'exit');
  original.kill();
  await exited;
  const { unlinkSync } = await import('node:fs');
  unlinkSync(join(base, 'canary'));
  const a = child(file, base, 'a');
  const b = child(file, base, 'b');
  const readyA = nextMessage(a);
  const readyB = nextMessage(b);
  expect(await readyA).toEqual({ event: 'ready' });
  expect(await readyB).toEqual({ event: 'ready' });
  const aEntered = nextMessage(a);
  const bEntered = nextMessage(b);
  const first = Promise.race([
    aEntered.then(message => ({ child: a, other: b, value: 'a', otherValue: 'b', otherEntered: bEntered, message })),
    bEntered.then(message => ({ child: b, other: a, value: 'b', otherValue: 'a', otherEntered: aEntered, message })),
  ]);
  a.send('start');
  b.send('start');
  const winner = await first;
  expect(winner.message).toEqual({ event: 'entered' });
  expect(readFileSync(ownerPath(base), 'utf8')).toBe(JSON.stringify({ ...recorded, state: 'abandoned' }));
  const winnerResult = nextMessage(winner.child);
  winner.child.send('release');
  expect(await winnerResult).toEqual({ event: 'result', result: { status: 'ok', value: winner.value } });
  expect(await winner.otherEntered).toEqual({ event: 'entered' });
  const otherResult = nextMessage(winner.other);
  winner.other.send('release');
  expect(await otherResult).toEqual({ event: 'result', result: { status: 'ok', value: winner.otherValue } });
  expect(existsSync(join(base, 'canary'))).toBe(false);
  expect(readdirSync(join(base, 'locks'))).toEqual(['packages']);
}, 15000);
