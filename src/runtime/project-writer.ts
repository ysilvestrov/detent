import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProtectedCapability, RuntimeIdentity } from '../mcp/registration.js';
import { sha256 } from './contract.js';
import { checkoutReceiptHash, checkoutTransactionId, parseCheckoutIntentInput, parseConsentReceipt, parseProtectedRecord, projectIdFor, scopeHashFor, type CheckoutIntentInput, type CheckoutReceipt, type ConsentReceipt, type ProjectBinding, type ProtectedRecord, type Scope } from './project-record.js';
import { protectedPath, withProtectedLock, type Locked, type WriterLease } from './protected-lock.js';

export interface ProjectWriter {
  read(): ProtectedRecord | null;
  assertCurrent(expected: number | null): void;
  prepare(expected: number | null, root: string, capability: ProtectedCapability, scope: Scope, freshConsent?: ConsentReceipt, checkout?: CheckoutIntentInput): ProtectedRecord;
  checkpoint(expected: number, root: string, step: number, assertCheckoutCurrent?: () => void): ProtectedRecord;
  activate(expected: number, root: string, verified?: { transactionId: string; assertCheckoutCurrent(): void }): ProtectedRecord;
  revoke(expected: number): ProtectedRecord;
  cleaned(expected: number, root: string): ProtectedRecord;
}

export function projectRegistrationPath(dataRoot: string, binding: ProjectBinding): string {
  return protectedPath(dataRoot, `projects/${projectIdFor(binding)}/registration.json`);
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
const samePin = (left: RuntimeIdentity, right: RuntimeIdentity): boolean => left.version === right.version && left.digest === right.digest;
const copy = <T>(value: T): T => structuredClone(value);
const conflict = (reason: string): never => { throw new Error(`project writer conflict: ${reason}`); };

function directory(dataRoot: string, relative: string): void {
  const parts = relative.split('/');
  for (let index = 1; index <= parts.length; index++) {
    const prefix = parts.slice(0, index).join('/');
    try { mkdirSync(protectedPath(dataRoot, prefix)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (!lstatSync(protectedPath(dataRoot, prefix)).isDirectory()) throw new Error('unsafe protected directory type');
  }
}

function bytesAt(dataRoot: string, relative: string): Buffer | null {
  const path = protectedPath(dataRoot, relative);
  try {
    if (!lstatSync(path).isFile()) throw new Error('unsafe protected registration: expected regular file');
    return readFileSync(path);
  } catch (error) { if (missing(error)) return null; throw error; }
}

function decode(bytes: Buffer): ProtectedRecord {
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('invalid protected registration JSON'); }
  if (typeof value === 'object' && value !== null && 'schemaVersion' in value && value.schemaVersion !== 2) {
    throw new Error('unsupported protected registration schema');
  }
  return parseProtectedRecord(value);
}

function nextRevision(record: ProtectedRecord | null): number {
  const revision = (record?.revision ?? 0) + 1;
  if (!Number.isSafeInteger(revision)) throw new Error('project writer revision overflow');
  return revision;
}

// This is an internal state writer. The future trusted installer must verify Git
// membership, native effective config, protected paths and actual user approval.
// The receipt records the caller's approval source and the operator's assumption
// after exact approval. It establishes neither approval nor actual profile protection.
function writerFor(dataRoot: string, binding: ProjectBinding, lease: WriterLease): ProjectWriter {
  const projectId = projectIdFor(binding);
  const parent = `projects/${projectId}`;
  const relative = `${parent}/registration.json`;
  let baseline = bytesAt(dataRoot, relative);
  let snapshot = baseline === null ? null : decode(baseline);
  if (snapshot !== null && (snapshot.projectId !== projectId
    || snapshot.mainRoot !== binding.mainRoot || snapshot.gitCommonDir !== binding.gitCommonDir)) conflict('binding identity');

  function unchanged(): void {
    lease.assertOwned();
    const current = bytesAt(dataRoot, relative);
    if (baseline === null ? current !== null : current === null || !baseline.equals(current)) conflict('registration bytes changed');
  }
  function expectedRevision(expected: number | null): void {
    unchanged();
    if ((expected !== null && (!Number.isSafeInteger(expected) || expected < 1)) || expected !== (snapshot?.revision ?? null)) {
      conflict('expected revision');
    }
  }
  function existing(): ProtectedRecord {
    if (snapshot === null) return conflict('registration is absent');
    return copy(snapshot);
  }
  function changedBinding(record: ProtectedRecord): string | undefined {
    if (record.gitExecutable !== binding.gitExecutable) return 'Git executable';
    if (record.gitCommonIdentity.dev !== binding.gitCommonIdentity.dev
      || record.gitCommonIdentity.ino !== binding.gitCommonIdentity.ino) return 'Git common directory metadata identity';
  }
  function publish(expected: number | null, proposal: ProtectedRecord, assertCheckoutCurrent?: () => void): ProtectedRecord {
    expectedRevision(expected);
    if (snapshot !== null && JSON.stringify(proposal) === JSON.stringify(snapshot)) {
      expectedRevision(expected);
      return copy(snapshot);
    }
    const validated = parseProtectedRecord({ ...proposal, revision: nextRevision(snapshot) });
    const bytes = Buffer.from(JSON.stringify(validated));
    directory(dataRoot, parent);
    assertCheckoutCurrent?.();
    expectedRevision(expected);
    const temporary = `${parent}/registration.${randomUUID()}.tmp`;
    lease.assertOwned();
    writeFileSync(protectedPath(dataRoot, temporary), bytes, { flag: 'wx' });
    try {
      const staged = bytesAt(dataRoot, temporary);
      if (staged === null || sha256(staged) !== sha256(bytes)) conflict('temporary bytes changed');
      const fd = openSync(protectedPath(dataRoot, temporary), 'r+');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      // Recheck every path, previous bytes and lease after staging, immediately
      // before the atomic replacement. Never restore an older grant on failure.
      const source = protectedPath(dataRoot, temporary);
      const destination = protectedPath(dataRoot, relative);
      assertCheckoutCurrent?.();
      expectedRevision(expected);
      const finalStaged = bytesAt(dataRoot, temporary);
      if (finalStaged === null || sha256(finalStaged) !== sha256(bytes)) conflict('temporary bytes changed');
      lease.assertOwned();
      renameSync(source, destination);
      baseline = bytes;
      snapshot = validated;
      return copy(validated);
    } finally {
      // An uncommitted file is removable only while it still has our exact bytes.
      // Foreign replacements and unsafe paths are retained for verified repair.
      try {
        const remaining = bytesAt(dataRoot, temporary);
        if (remaining !== null && sha256(remaining) === sha256(bytes)) unlinkSync(protectedPath(dataRoot, temporary));
      } catch { /* Do not mask publication failure or roll a committed record back. */ }
    }
  }

  return {
    read() { unchanged(); return copy(snapshot); },
    assertCurrent: expectedRevision,
    prepare(expected, root, capability, scope, freshConsent, checkout) {
      expectedRevision(expected);
      const receipt = freshConsent === undefined ? undefined : parseConsentReceipt(freshConsent);
      const scopeHash = scopeHashFor(binding, capability, scope);
      const proposed = checkout === undefined ? undefined : parseCheckoutIntentInput(checkout);
      let next: ProtectedRecord;
      if (snapshot === null) {
        if (receipt === undefined) throw new Error('fresh consent required for new registration');
        next = {
          mainRoot: binding.mainRoot, gitCommonDir: binding.gitCommonDir, gitCommonIdentity: binding.gitCommonIdentity,
          gitExecutable: binding.gitExecutable, schemaVersion: 2, projectId, revision: 1, enabled: true,
          capabilities: [], worktrees: [], scopes: [], cleanupPending: [], revokedAt: null, checkoutReceipts: [], checkoutIntent: null,
        };
      } else {
        next = existing();
        const changed = changedBinding(next);
        if (changed !== undefined) {
          if (next.enabled) conflict(`${changed} binding changed`);
          if (next.revokedAt === null || next.scopes.length !== 0 || next.worktrees.some(tree => tree.state !== 'pending')) {
            conflict(`${changed} change requires explicit revoke`);
          }
          if (receipt === undefined) throw new Error(`fresh consent required after ${changed} change`);
          next.gitExecutable = binding.gitExecutable;
          next.gitCommonIdentity = binding.gitCommonIdentity;
        }
      }
      if (next.checkoutIntent !== null) {
        const intent = next.checkoutIntent;
        if (!proposed || intent.root !== root || intent.scopeHash !== scopeHash || !samePin(intent.pin, capability)
          || intent.pin.generation !== proposed.generation || JSON.stringify(intent.steps) !== JSON.stringify(proposed.steps)
          || JSON.stringify(intent.ownedBlockHashes) !== JSON.stringify(proposed.ownedBlockHashes)
          || (receipt !== undefined && JSON.stringify(receipt) !== JSON.stringify(intent.approval))) {
          return conflict('another checkout transaction is pending');
        }
        expectedRevision(expected);
        return next;
      }
      const previousScope = next.scopes.find(item => samePin(item, capability));
      const reusable = next.enabled && previousScope?.scopeHash === scopeHash;
      const capabilityIndex = next.capabilities.findIndex(item => samePin(item, capability));
      if (capabilityIndex < 0) next.capabilities.push(copy(capability));
      else next.capabilities[capabilityIndex] = copy(capability);
      if (!reusable) {
        if (receipt === undefined) throw new Error('project writer conflict: scope requires fresh consent');
        next.scopes = next.scopes.filter(item => !samePin(item, capability));
        next.scopes.push({
          version: capability.version, digest: capability.digest, consumerScope: scope.consumerScope, setupPolicy: scope.setupPolicy,
          nodeExecutable: scope.nodeExecutable, scopeHash, ...receipt,
        });
        for (const tree of next.worktrees) if (samePin(tree, capability)) tree.state = 'pending';
      }
      next.enabled = true;
      const pending = (path: string): void => {
        const tree = next.worktrees.find(item => item.root === path);
        if (tree) { tree.version = capability.version; tree.digest = capability.digest; tree.state = 'pending'; }
        else next.worktrees.push({ root: path, configPath: join(path, '.codex', 'config.toml'), version: capability.version, digest: capability.digest, state: 'pending' });
      };
      if (snapshot === null) pending(binding.mainRoot);
      pending(root);
      if (proposed) {
        const previous = next.checkoutReceipts.find(item => item.root === root);
        const intent = {
          root, pin: { version: capability.version, digest: capability.digest, generation: proposed.generation }, scopeHash,
          startedRevision: nextRevision(snapshot), revokedAt: next.revokedAt,
          previousPin: previous?.pin ?? null, previousReceiptHash: checkoutReceiptHash(previous),
          steps: proposed.steps, ownedBlockHashes: proposed.ownedBlockHashes, approval: receipt ?? null,
        };
        next.checkoutIntent = { ...intent, id: checkoutTransactionId(projectId, intent), completed: 0 };
      }
      return publish(expected, next);
    },
    checkpoint(expected, root, step, assertCheckoutCurrent) {
      expectedRevision(expected);
      const next = existing();
      const changed = changedBinding(next);
      if (changed !== undefined) conflict(`${changed} binding changed`);
      const intent = next.checkoutIntent;
      if (!intent || intent.root !== root || step !== intent.completed + 1 || step > intent.steps.length) {
        return conflict('checkout checkpoint is not the next step of the current intent');
      }
      intent.completed = step;
      return publish(expected, next, assertCheckoutCurrent);
    },
    activate(expected, root, verified) {
      expectedRevision(expected);
      const next = existing();
      const changed = changedBinding(next);
      if (changed !== undefined) conflict(`${changed} binding changed`);
      if (!next.enabled) conflict('registration disabled; scope revoked');
      const tree = next.worktrees.find(item => item.root === root);
      if (!tree) return conflict('worktree outside inventory');
      if (!next.scopes.some(item => samePin(item, tree))) conflict('worktree has no current scope');
      const intent = next.checkoutIntent;
      if (intent === null && verified === undefined && tree.state === 'active') return next;
      if (!intent || intent.root !== root || intent.completed !== intent.steps.length || verified?.transactionId !== intent.id) {
        return conflict('activation requires the complete verified checkout intent');
      }
      const receipt: CheckoutReceipt = {
        root, pin: intent.pin, scopeHash: intent.scopeHash, verifiedRevision: nextRevision(snapshot), revokedAt: intent.revokedAt,
        transactionId: intent.id, ownedBlockHashes: intent.ownedBlockHashes, approval: intent.approval,
      };
      next.checkoutReceipts = next.checkoutReceipts.filter(item => item.root !== root);
      next.checkoutReceipts.push(receipt);
      next.checkoutIntent = null;
      tree.state = 'active';
      next.cleanupPending = next.cleanupPending.filter(path => path !== tree.root);
      return publish(expected, next, verified.assertCheckoutCurrent);
    },
    revoke(expected) {
      expectedRevision(expected);
      const next = existing();
      if (!next.enabled) { expectedRevision(expected); return next; }
      next.enabled = false;
      next.scopes = [];
      next.checkoutIntent = null;
      next.worktrees.forEach(tree => { tree.state = 'pending'; });
      next.cleanupPending = next.worktrees.map(tree => tree.root);
      next.revokedAt = nextRevision(snapshot);
      // The cutoff belongs to the revision being published, so validate together.
      next.revision = next.revokedAt;
      return publish(expected, next);
    },
    cleaned(expected, root) {
      expectedRevision(expected);
      const next = existing();
      if (!next.worktrees.some(tree => tree.root === root)) conflict('cleanup root outside inventory');
      if (next.checkoutIntent !== null && next.cleanupPending.includes(root)) conflict('checkout transaction is pending');
      next.cleanupPending = next.cleanupPending.filter(path => path !== root);
      return publish(expected, next);
    },
  };
}

export async function withProjectWriter<T>(dataRoot: string, binding: ProjectBinding,
  action: (writer: ProjectWriter) => T | Promise<T>): Promise<Locked<T>> {
  const pinnedBinding: ProjectBinding = {
    mainRoot: binding.mainRoot, gitCommonDir: binding.gitCommonDir, gitExecutable: binding.gitExecutable,
    gitCommonIdentity: { dev: binding.gitCommonIdentity.dev, ino: binding.gitCommonIdentity.ino },
  };
  const projectId = projectIdFor(pinnedBinding);
  return withProtectedLock(dataRoot, { kind: 'project', projectId }, lease => action(writerFor(dataRoot, pinnedBinding, lease)));
}
