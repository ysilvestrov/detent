import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkedNativePath } from '../mcp/git-metadata.js';
import { checkoutReceiptHash, type CheckoutCleanup, type CheckoutReceipt, type ProjectBinding, type ProtectedRecord } from '../runtime/project-record.js';
import { projectRegistrationPath, withProjectWriter } from '../runtime/project-writer.js';
import { sha256 } from '../runtime/contract.js';
import { planLocalCodexConfig } from '../install/codex-config.js';

export type PermissionRevokeInput = { dataRoot: string; binding: ProjectBinding };
export type PermissionCleanupResult = { root: string; status: 'cleaned' } | { root: string; status: 'pending'; reason: string };
export type PermissionRevokeResult =
  | { status: 'not-registered'; cleanup: readonly [] }
  | { status: 'busy'; cleanup: readonly [] }
  | { status: 'revoked' | 'needs-action'; revision: number; revokedAt: number | null; cleanup: PermissionCleanupResult[] };

type Identity = { dev: bigint; ino: bigint };
type Observation = { path: string; identity: Identity | null; bytes: Buffer | null };
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
const sameIdentity = (left: Identity | null, right: Identity | null): boolean => left === null || right === null
  ? left === right : left.dev === right.dev && left.ino === right.ino;

function observeConfig(root: string): Observation[] {
  checkedNativePath(root, 'checkout root');
  const configPath = join(root, '.codex', 'config.toml');
  const observations: Observation[] = [];
  for (const path of [root, join(root, '.codex'), configPath]) {
    let stat;
    try { stat = lstatSync(path, { bigint: true }); }
    catch (error) {
      if (!missing(error)) throw error;
      observations.push({ path, identity: null, bytes: null });
      continue;
    }
    if (stat.dev < 0n || stat.ino <= 0n || realpathSync.native(path) !== path) throw new Error(`unsafe or noncanonical checkout path: ${path}`);
    if (path === configPath) {
      if (!stat.isFile() || stat.nlink !== 1n) throw new Error('unsafe Codex config type or hard link');
      const bytes = readFileSync(path);
      const after = lstatSync(path, { bigint: true });
      if (!sameIdentity(stat, after)) throw new Error('Codex config identity changed while reading');
      observations.push({ path, identity: stat, bytes });
    } else {
      if (!stat.isDirectory()) throw new Error(`unsafe checkout ancestor type: ${path}`);
      observations.push({ path, identity: stat, bytes: null });
    }
  }
  // An absent ancestor makes all deeper paths absent; avoid trusting an impossible
  // file observation produced after that point.
  if (observations[1]?.identity === null || observations[0]?.identity === null) {
    observations[2] = { path: configPath, identity: null, bytes: null };
  }
  return observations;
}

function assertUnchanged(observations: readonly Observation[]): void {
  for (const observed of observations) {
    let stat;
    try { stat = lstatSync(observed.path, { bigint: true }); }
    catch (error) { if (missing(error)) stat = null; else throw error; }
    if (observed.identity === null ? stat !== null : stat === null || !sameIdentity(observed.identity, stat)
      || realpathSync.native(observed.path) !== observed.path) throw new Error(`checkout path identity changed: ${observed.path}`);
    if (observed.bytes !== null) {
      if (!stat?.isFile() || stat.nlink !== 1n || !readFileSync(observed.path).equals(observed.bytes)) {
        throw new Error('Codex config bytes changed before replacement');
      }
    }
  }
}

function atomicReplace(observations: Observation[], after: Buffer): void {
  const file = observations[2]!;
  if (file.identity === null) throw new Error('Codex config parent or file is absent');
  const temporary = join(dirname(file.path), `.detent-permissions-${randomUUID()}.tmp`);
  let owned: Identity | null = null;
  try {
    assertUnchanged(observations);
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      owned = fstatSync(fd, { bigint: true });
      writeFileSync(fd, after);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const staged = lstatSync(temporary, { bigint: true });
    if (!staged.isFile() || staged.nlink !== 1n || !sameIdentity(owned, staged) || !readFileSync(temporary).equals(after)) {
      throw new Error('staged Codex config changed before replacement');
    }
    assertUnchanged(observations);
    renameSync(temporary, file.path);
  } finally {
    try {
      const remaining = lstatSync(temporary, { bigint: true });
      if (owned && sameIdentity(owned, remaining) && readFileSync(temporary).equals(after)) unlinkSync(temporary);
    } catch { /* Leave an unproven temporary for inspection. */ }
  }
}

function serverPin(dataRoot: string, binding: ProjectBinding, pin: CheckoutReceipt['pin'] | CheckoutCleanup['pin']) {
  return {
    node: pin.nodeExecutable,
    entrypoint: join(dataRoot, 'packages', pin.version, pin.digest, pin.generation, 'dist', 'cli.js'),
    registration: projectRegistrationPath(dataRoot, binding),
  };
}

function planCleanup(dataRoot: string, binding: ProjectBinding, record: ProtectedRecord, root: string,
  current: Buffer | null) {
  const receipt = record.checkoutReceipts.find(item => item.root === root);
  const archive = record.checkoutCleanup.find(item => item.root === root);
  // A missing file contains no active approval. This is safe even if its old
  // receipt is unavailable, after observeConfig has checked its canonical path.
  if (current === null) return { kind: 'unchanged', after: null } as const;
  if (archive) {
    // The archive describes the interrupted approved image; restoration APIs
    // would reinsert approve. Revoke only from its exact block hash. An exact
    // old receipt can instead establish a still-present prior approval.
    const previous = record.checkoutReceipts.find(item => item.root === root
      && checkoutReceiptHash(item) === archive.previousReceiptHash);
    if (previous) {
      const previousPlan = planLocalCodexConfig({ mode: 'revoke', current, pin: serverPin(dataRoot, binding, previous.pin),
        ownedBlockHash: previous.ownedBlockHashes.codexConfig, tracked: false,
        history: { verifiedRevision: previous.verifiedRevision, revokedAt: record.revokedAt } });
      if (sha256(current) === archive.beforeHash) return previousPlan;
      // Repeating after an earlier cleanup write may observe the exact prior
      // owned block with approval already absent, before `cleaned` checkpoint.
      if (!('reason' in previousPlan) && previousPlan.kind === 'unchanged') return previousPlan;
    }
    const plan = planLocalCodexConfig({ mode: 'revoke', current, pin: serverPin(dataRoot, binding, archive.pin),
      ownedBlockHash: archive.ownedBlockHash, tracked: false,
      history: { verifiedRevision: null, revokedAt: record.revokedAt } });
    if ('reason' in plan) return plan;
    // Removing an active approval is allowed only from the precise image the
    // interrupted transaction intended to publish. A byte-exact already
    // cleaned image is unchanged and remains safe for retry.
    if (plan.kind === 'change' && sha256(current) !== archive.afterHash) {
      return { kind: 'needs-action', reason: 'config differs from the archived approved image' } as const;
    }
    return plan;
  }
  if (receipt) {
    return planLocalCodexConfig({ mode: 'revoke', current, pin: serverPin(dataRoot, binding, receipt.pin),
      ownedBlockHash: receipt.ownedBlockHashes.codexConfig, tracked: false,
      history: { verifiedRevision: receipt.verifiedRevision, revokedAt: record.revokedAt } });
  }
  throw new Error('no verified checkout receipt or cleanup archive proves local config ownership');
}

function cleanupRoot(dataRoot: string, binding: ProjectBinding, record: ProtectedRecord, root: string): void {
  const observations = observeConfig(root);
  const current = observations[2]?.bytes ?? null;
  const plan = planCleanup(dataRoot, binding, record, root, current);
  if ('reason' in plan) throw new Error(plan.reason);
  const after = plan.after;
  if (after !== null && (current === null || !current.equals(after))) atomicReplace(observations, after);
  const verified = observeConfig(root);
  if (after === null ? verified[2]?.bytes !== null : verified[2]?.bytes === null || !verified[2]!.bytes!.equals(after)) {
    throw new Error('Codex config postwrite bytes differ from the planned revoke image');
  }
}

/** Disable the protected registration first, then best-effort clean exact owned local approve entries. */
export async function revokeLocalPermissions(input: PermissionRevokeInput): Promise<PermissionRevokeResult> {
  const locked = await withProjectWriter(input.dataRoot, input.binding, writer => {
    const before = writer.read();
    if (before === null) return { status: 'not-registered', cleanup: [] } as const;
    // Admission is disabled before any checkout config is inspected or changed.
    let record = writer.revoke(before.revision);
    const cleanup: PermissionCleanupResult[] = [];
    for (const worktree of record.worktrees) {
      if (!record.cleanupPending.includes(worktree.root)) {
        cleanup.push({ root: worktree.root, status: 'cleaned' });
        continue;
      }
      try {
        cleanupRoot(input.dataRoot, input.binding, record, worktree.root);
        record = writer.cleaned(record.revision, worktree.root);
        cleanup.push({ root: worktree.root, status: 'cleaned' });
      } catch (error) {
        cleanup.push({ root: worktree.root, status: 'pending', reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return { status: record.cleanupPending.length === 0 ? 'revoked' : 'needs-action', revision: record.revision,
      revokedAt: record.revokedAt, cleanup } as const;
  });
  if (locked.status === 'busy') return { status: 'busy', cleanup: [] };
  return locked.value;
}
