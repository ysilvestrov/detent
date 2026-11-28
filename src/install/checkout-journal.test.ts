import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { CheckoutIntentInput, ProjectBinding, Scope } from '../runtime/project-record.js';
import { projectRegistrationPath, withProjectWriter, type ProjectWriter } from '../runtime/project-writer.js';
import { applyCheckoutJournal, verifyAndActivateCheckoutJournal, type CheckoutEdit } from './checkout-journal.js';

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
      if (String(args[0]).includes('.detent-checkout-')) opened.set(fd, String(args[0]));
      return fd;
    },
    closeSync: (fd: number) => {
      fs.closeSync(fd);
      const path = opened.get(fd);
      opened.delete(fd);
      if (path && faults.afterStage) {
        const action = faults.afterStage;
        faults.afterStage = undefined;
        action(path);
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
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      fs.writeFileSync(...args);
      if (/registration\.[^.]+\.tmp$/.test(String(args[0])) && faults.afterRegistrationStage) {
        const action = faults.afterRegistrationStage;
        faults.afterRegistrationStage = undefined;
        action();
      }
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
  const scope: Scope = { consumerScope: 'codex-local-project', setupPolicy: 'standard-contract-v1', nodeExecutable };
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
    await expect(run(f, w => applyCheckoutJournal(w, 1, f.root, f.edits))).resolves.toMatchObject({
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
      return applyCheckoutJournal(w, 1, f.root, f.edits);
    })).rejects.toThrow('interrupted after stage');
    expect(file(f.ignore)).toBe(ignoreBefore);
    expect(file(f.config)).toBe(tomlBefore);
    expect(readdirSync(f.root).sort()).toEqual(['.codex', '.git', '.gitignore']);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, checkoutIntent: { completed: 0 } });
    await expect(run(f, w => applyCheckoutJournal(w, 1, f.root, f.edits))).resolves.toMatchObject({ value: { revision: 3, checkoutIntent: { completed: 2 } } });
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(tomlAfter);
  });

  test('accounts for an already-renamed destination without replacing its inode a second time', async () => {
    const f = fixture();
    await expect(run(f, w => {
      prepare(w, f);
      faults.afterRename = () => { throw new Error('interrupted after rename'); };
      return applyCheckoutJournal(w, 1, f.root, f.edits);
    })).rejects.toThrow('interrupted after rename');
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(tomlBefore);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, checkoutIntent: { completed: 0 } });
    const inode = lstatSync(f.ignore, { bigint: true }).ino;
    faults.afterRename = path => expect(path).toBe(f.config);
    await expect(run(f, w => applyCheckoutJournal(w, 1, f.root, f.edits))).resolves.toMatchObject({ value: { revision: 3, checkoutIntent: { completed: 2 } } });
    expect(lstatSync(f.ignore, { bigint: true }).ino).toBe(inode);
    expect(file(f.config)).toBe(tomlAfter);
  });

  test('leaves third bytes intact and performs no earlier or later rename', async () => {
    const f = fixture();
    await run(f, w => prepare(w, f));
    writeFileSync(f.config, '# foreign third bytes\r\n');
    await expect(run(f, w => applyCheckoutJournal(w, 1, f.root, f.edits))).rejects.toThrow(/checkout.*bytes/i);
    expect(file(f.ignore)).toBe(ignoreBefore);
    expect(file(f.config)).toBe('# foreign third bytes\r\n');
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, checkoutReceipts: [], checkoutIntent: { completed: 0 } });
  });

  test('keeps the previous receipt after native bytes are written until successful verification after restart', async () => {
    const f = fixture();
    await run(f, async w => {
      prepare(w, f);
      applyCheckoutJournal(w, 1, f.root, f.edits);
      await verifyAndActivateCheckoutJournal(w, 3, f.root, f.edits, async () => true);
    });
    const original = JSON.parse(file(f.path)).checkoutReceipts;
    const restored = tomlAfter + '# explicit restoration fixture\n';
    const edits: CheckoutEdit[] = [
      { ...f.edits[0]!, beforeHash: hash(ignoreAfter) },
      { ...f.edits[1]!, beforeHash: hash(tomlAfter), after: Buffer.from(restored) },
    ];
    await expect(run(f, async w => {
      expect(prepare(w, f, 4, edits, nextGeneration)).toMatchObject({ revision: 5, checkoutReceipts: original, worktrees: [{ state: 'pending' }] });
      applyCheckoutJournal(w, 5, f.root, edits);
      return verifyAndActivateCheckoutJournal(w, 7, f.root, edits, async () => { throw new Error('interrupted after native write'); });
    })).rejects.toThrow('interrupted after native write');
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(restored);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 7, worktrees: [{ state: 'pending' }], checkoutReceipts: original, checkoutIntent: { completed: 2 } });
    await expect(run(f, w => verifyAndActivateCheckoutJournal(w, 7, f.root, edits, async () => true))).resolves.toMatchObject({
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
      return applyCheckoutJournal(w, 1, f.root, edits);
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
      return applyCheckoutJournal(w, 1, f.root, f.edits);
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
      return applyCheckoutJournal(w, 1, f.root, f.edits);
    })).rejects.toThrow(/checkout bytes or identity changed/i);
    expect(file(f.ignore)).toBe('# foreign edit during staged read\r\n');
    expect(file(f.config)).toBe(tomlBefore);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 1, worktrees: [{ state: 'pending' }], checkoutIntent: { completed: 0 } });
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
      return applyCheckoutJournal(w, 1, f.root, configOnly);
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
      return applyCheckoutJournal(w, 1, f.root, f.edits);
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
      expect(() => applyCheckoutJournal(w, 1, f.root, f.edits)).toThrow(/ownership changed/i);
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
      expect(() => w.activate(1, f.root, { transactionId: pending.checkoutIntent!.id, assertCheckoutCurrent() {} })).toThrow(/complete verified/i);
      applyCheckoutJournal(w, 1, f.root, f.edits);
      expect(() => w.activate(3, f.root)).toThrow(/complete verified/i);
      expect(() => w.activate(3, f.root, { transactionId: 'f'.repeat(64), assertCheckoutCurrent() {} })).toThrow(/complete verified/i);
    });
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(tomlAfter);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 3, worktrees: [{ state: 'pending' }], checkoutReceipts: [], checkoutIntent: { completed: 2 } });
  });

  test('changes during a fresh verification await preserve the previous receipt and block activation', async () => {
    const f = fixture();
    const before = await run(f, async w => {
      prepare(w, f);
      applyCheckoutJournal(w, 1, f.root, f.edits);
      return verifyAndActivateCheckoutJournal(w, 3, f.root, f.edits, async () => true);
    });
    expect(before.status).toBe('ok');
    const receipt = JSON.parse(file(f.path)).checkoutReceipts;
    const edits = [
      { ...f.edits[0]!, beforeHash: hash(ignoreAfter) },
      { ...f.edits[1]!, beforeHash: hash(tomlAfter) },
    ];
    await expect(run(f, w => {
      prepare(w, f, 4, edits, nextGeneration);
      applyCheckoutJournal(w, 5, f.root, edits);
      return verifyAndActivateCheckoutJournal(w, 7, f.root, edits, async () => {
        await Promise.resolve();
        writeFileSync(f.config, '# independent edit after native read\r\n');
        return true;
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
      applyCheckoutJournal(w, 1, f.root, f.edits);
      faults.afterRegistrationStage = () => writeFileSync(f.config, foreign);
      return verifyAndActivateCheckoutJournal(w, 3, f.root, f.edits, async () => true);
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
      applyCheckoutJournal(w, 1, f.root, f.edits);
      return verifyAndActivateCheckoutJournal(w, 3, f.root, f.edits, async () => {
        await Promise.resolve();
        w.revoke(3);
        return true;
      });
    })).rejects.toThrow(/expected revision/i);
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(tomlAfter);
    expect(JSON.parse(file(f.path))).toMatchObject({ revision: 4, enabled: false, revokedAt: 4,
      worktrees: [{ state: 'pending' }], checkoutReceipts: [], checkoutIntent: null });
  });

  test('serializes competing revoke, refuses a competing prepare, and rejects replay across cutoff', async () => {
    const f = fixture();
    await run(f, async w => {
      prepare(w, f);
      applyCheckoutJournal(w, 1, f.root, f.edits);
      await verifyAndActivateCheckoutJournal(w, 3, f.root, f.edits, async () => true);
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
      applyCheckoutJournal(w, 5, f.root, edits);
      return verifyAndActivateCheckoutJournal(w, 7, f.root, edits, async () => {
        await expect(run(f, peer => peer.revoke(7))).resolves.toEqual({ status: 'busy' });
        return false;
      });
    })).rejects.toThrow(/native configuration was not verified/i);
    await expect(run(f, w => w.revoke(7))).resolves.toMatchObject({ value: { revision: 8, enabled: false, revokedAt: 8, checkoutReceipts: receipts, checkoutIntent: null } });
    await run(f, async w => {
      expect(() => applyCheckoutJournal(w, 7, f.root, edits)).toThrow(/expected revision/i);
      expect(() => applyCheckoutJournal(w, 8, f.root, edits)).toThrow(/no current intent/i);
      await expect(verifyAndActivateCheckoutJournal(w, 8, f.root, edits, async () => true)).rejects.toThrow(/no current intent/i);
      expect(() => w.prepare(8, f.root, f.capability, f.scope, undefined, request(edits, nextGeneration))).toThrow(/fresh consent/i);
      expect(w.read()).toMatchObject({ revision: 8, revokedAt: 8, worktrees: [{ state: 'pending' }], checkoutReceipts: receipts, checkoutIntent: null });
    });
    expect(file(f.ignore)).toBe(ignoreAfter);
    expect(file(f.config)).toBe(tomlAfter);
  }, 10_000);
});
