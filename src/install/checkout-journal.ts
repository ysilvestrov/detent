import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkedNativePath } from '../mcp/git-metadata.js';
import { sha256 } from '../runtime/contract.js';
import { CURRENT_SETUP_POLICY, type CheckoutStep, type ProtectedRecord } from '../runtime/project-record.js';
import type { ProjectWriter } from '../runtime/project-writer.js';

export type CheckoutEdit = Omit<CheckoutStep, 'afterHash'> & { after: Buffer | null };
export type LocalCheckoutTarget = {
  phase: 'before-config' | 'after-config'; root: string; transactionId: string; configHash: string | null;
};
export type LocalCheckoutVerification = {
  kind: 'local-file'; root: string; transactionId: string; configHash: string | null;
};

type Identity = { dev: bigint; ino: bigint };
type File = { identity: Identity; hash: string; bytes: Buffer };
type Edit = { key: string; path: string; after: Buffer | null; parents: string[]; file: File | null };
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
function conflict(message: string): never { throw new Error(`checkout journal conflict: ${message}`); }

function sameIdentity(a: Identity | null, b: Identity | null): boolean {
  return a === null || b === null ? a === b : a.dev === b.dev && a.ino === b.ino;
}

function nativeStat(path: string, kind: 'file' | 'directory') {
  let stat;
  try { stat = lstatSync(path, { bigint: true }); }
  catch (error) { if (missing(error)) return null; throw error; }
  if (stat.ino <= 0n || stat.dev < 0n || (kind === 'directory' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) {
    return conflict(`unsafe checkout ${kind} type, link or identity: ${path}`);
  }
  checkedNativePath(path, `checkout ${kind}`);
  return stat;
}

function readFile(path: string): File | null {
  const identity = nativeStat(path, 'file');
  if (identity === null) return null;
  const bytes = readFileSync(path);
  if (!sameIdentity(identity, nativeStat(path, 'file'))) conflict(`checkout file identity changed: ${path}`);
  return { identity, hash: sha256(bytes), bytes };
}

function parentsOf(path: string): string[] {
  const parents = [dirname(path)];
  while (dirname(parents[0]!) !== parents[0]) parents.unshift(dirname(parents[0]!));
  return parents;
}

function inspectAttempt(writer: ProjectWriter, expected: number, root: string, edits: readonly CheckoutEdit[]) {
  writer.assertCurrent(expected);
  const record = writer.read();
  const intent = record?.checkoutIntent;
  if (!intent || intent.root !== root) return conflict('no current intent for this checkout');
  const scope = record.scopes.find(item => item.version === intent.pin.version && item.digest === intent.pin.digest
    && item.scopeHash === intent.scopeHash);
  if (!scope || scope.setupPolicy !== CURRENT_SETUP_POLICY) throw new Error('unsupported current setup policy');
  if (intent.steps.length !== edits.length) return conflict('edit count does not match the current intent');
  const checkout = checkedNativePath(root, 'checkout root');
  const ancestors = new Map<string, Identity | null>();

  function assertParents(parents: readonly string[]): void {
    for (const parent of parents) {
      if (!sameIdentity(ancestors.get(parent)!, nativeStat(parent, 'directory'))) conflict(`checkout ancestor changed: ${parent}`);
    }
  }
  const plan = intent.steps.map(({ subject, path: key, beforeHash, afterHash }, index): Edit => {
    const supplied = edits[index];
    if (!supplied || supplied.subject !== subject || supplied.path !== key || supplied.beforeHash !== beforeHash
      || (supplied.after !== null && !Buffer.isBuffer(supplied.after))) return conflict('edit key or old bytes do not match the current intent');
    const after = supplied.after === null ? null : Buffer.from(supplied.after);
    if ((after === null ? null : sha256(after)) !== afterHash || (after === null && beforeHash !== null)) {
      return conflict('edit bytes do not match the current intent');
    }
    const path = join(checkout, key);
    const parents = parentsOf(path);
    for (const parent of parents) {
      if (!ancestors.has(parent)) ancestors.set(parent, nativeStat(parent, 'directory'));
    }
    if (!ancestors.get(checkout)) return conflict('checkout root has no physical directory identity');
    assertParents(parents);
    const file = readFile(path);
    const hash = file?.hash ?? null;
    const isAfter = after === null ? file === null : file !== null && file.bytes.equals(after);
    if (!isAfter && (index < intent.completed || hash !== beforeHash)) return conflict(`unexpected checkout bytes: ${key}`);
    return { key, path, after, parents, file };
  });

  const allParents = [...ancestors.keys()];
  function assertAll(revision: number): void {
    writer.assertCurrent(revision);
    assertParents(allParents);
    for (const edit of plan) {
      const observed = readFile(edit.path);
      if (!sameIdentity(observed?.identity ?? null, edit.file?.identity ?? null)
        || (observed !== null && !observed.bytes.equals(edit.file!.bytes))) conflict(`checkout bytes or identity changed: ${edit.key}`);
    }
    assertParents(allParents);
    writer.assertCurrent(revision);
  }

  function write(edit: Edit, revision: number): void {
    const after = edit.after;
    if (after === null || edit.file?.bytes.equals(after)) return;
    assertAll(revision);
    for (const [index, parent] of edit.parents.entries()) {
      if (ancestors.get(parent) !== null) continue;
      writer.assertCurrent(revision);
      assertParents(edit.parents.slice(0, index + 1));
      mkdirSync(parent);
      const created = nativeStat(parent, 'directory');
      if (!created) return conflict(`created checkout ancestor is absent: ${parent}`);
      ancestors.set(parent, created);
    }

    const temporary = join(dirname(edit.path), `.detent-checkout-${randomUUID()}.tmp`);
    assertAll(revision);
    let owned: Identity | undefined;
    try {
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        owned = fstatSync(fd, { bigint: true });
        writeFileSync(fd, after);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      const assertStaged = (): File => {
        const staged = readFile(temporary);
        if (!staged || !owned || !sameIdentity(staged.identity, owned) || !staged.bytes.equals(after)) return conflict('staged checkout file changed');
        return staged;
      };
      assertParents(edit.parents);
      assertStaged();
      assertAll(revision);
      const staged = assertStaged();
      assertParents(edit.parents);
      writer.assertCurrent(revision);
      renameSync(temporary, edit.path);
      edit.file = staged;
    } finally {
      try {
        assertParents(edit.parents);
        const remaining = owned === undefined ? null : readFile(temporary);
        if (remaining && owned && sameIdentity(remaining.identity, owned) && remaining.bytes.equals(after)) unlinkSync(temporary);
      } catch { /* An unproven temporary or replaced ancestor is left for repair. */ }
    }
  }

  assertAll(expected);
  return { record, intent, plan, write, assertAll };
}

type LocalTargetCapture = {
  target: LocalCheckoutTarget; root: string; transactionId: string; configHash: string | null;
};

function localTarget(phase: LocalCheckoutTarget['phase'], attempt: ReturnType<typeof inspectAttempt>): LocalTargetCapture {
  const config = attempt.plan.at(-1);
  if (!config) return conflict('checkout intent has no config image');
  const root = attempt.intent.root;
  const transactionId = attempt.intent.id;
  const configHash = config.file?.hash ?? null;
  return { target: Object.freeze({ phase, root, transactionId, configHash }), root, transactionId, configHash };
}

function assertLocalVerification(value: unknown, captured: LocalTargetCapture): asserts value is LocalCheckoutVerification {
  if (typeof value !== 'object' || value === null
    || (value as Record<string, unknown>).kind !== 'local-file'
    || (value as Record<string, unknown>).root !== captured.root
    || (value as Record<string, unknown>).transactionId !== captured.transactionId
    || (value as Record<string, unknown>).configHash !== captured.configHash) {
    throw new Error('local checkout verification does not match the captured target');
  }
}

// Trusted setup or repair recomputes the edits from the pinned package,
// checkout and prior state. The intent indexes hashes and keeps TOML last.
// The project lease serializes cooperating Detent writers. These observations
// support process recovery on a working filesystem, not conditional replacement
// against external editors or storage-crash publication ordering.
// The mandatory local check runs after prerequisite checkpoints and before
// project config publication. It must inspect actual local ownership/config,
// Git index/ignore, binding, generation, and static paths; matching planned
// bytes alone is insufficient and does not prove effective/native policy.
export function applyCheckoutJournal(writer: ProjectWriter, expected: number, root: string, edits: readonly CheckoutEdit[], beforeConfig: (target: LocalCheckoutTarget) => LocalCheckoutVerification): ProtectedRecord;
export function applyCheckoutJournal(writer: ProjectWriter, expected: number, root: string, edits: readonly CheckoutEdit[], beforeConfig: (target: LocalCheckoutTarget) => Promise<LocalCheckoutVerification>): Promise<ProtectedRecord>;
export function applyCheckoutJournal(writer: ProjectWriter, expected: number, root: string, edits: readonly CheckoutEdit[], beforeConfig: (target: LocalCheckoutTarget) => LocalCheckoutVerification | Promise<LocalCheckoutVerification>): ProtectedRecord | Promise<ProtectedRecord> {
  if (typeof beforeConfig !== 'function') return conflict('pre-config verification callback is required');
  const attempt = inspectAttempt(writer, expected, root, edits);
  const captured = localTarget('before-config', attempt);
  let current = attempt.record;
  function checked(finish: () => ProtectedRecord): ProtectedRecord | Promise<ProtectedRecord> {
    const revision = current.revision;
    const complete = (verified: unknown): ProtectedRecord => {
      attempt.assertAll(revision);
      assertLocalVerification(verified, captured);
      return finish();
    };
    attempt.assertAll(revision);
    let verified: LocalCheckoutVerification | Promise<LocalCheckoutVerification>;
    try { verified = beforeConfig(captured.target); }
    catch (error) { attempt.assertAll(revision); throw error; }
    if (verified !== null && typeof verified === 'object'
      && typeof (verified as { then?: unknown }).then === 'function') {
      return Promise.resolve(verified).then(complete, error => { attempt.assertAll(revision); throw error; });
    }
    return complete(verified);
  }
  for (const [index, edit] of attempt.plan.entries()) {
    if (index < attempt.intent.completed) continue;
    const revision = current.revision;
    if (index === attempt.plan.length - 1) {
      return checked(() => {
        attempt.write(edit, revision);
        current = writer.checkpoint(revision, root, index + 1, () => attempt.assertAll(revision));
        attempt.assertAll(current.revision);
        return current;
      });
    }
    attempt.write(edit, revision);
    current = writer.checkpoint(revision, root, index + 1, () => attempt.assertAll(revision));
  }
  // Completed recovery still checks current prerequisites and preserves the
  // sync/async callback's return contract without another native replacement.
  return checked(() => current);
}

// The caller must freshly verify the completed local project configuration and
// its binding. The coordinator guards the full byte plan and physical ancestors
// across that await and registration publication; this is not native proof.
export async function verifyAndActivateCheckoutJournal(writer: ProjectWriter, expected: number, root: string, edits: readonly CheckoutEdit[], verify: (target: LocalCheckoutTarget) => Promise<LocalCheckoutVerification>): Promise<ProtectedRecord> {
  const attempt = inspectAttempt(writer, expected, root, edits);
  if (attempt.intent.completed !== attempt.intent.steps.length) return conflict('checkout intent is incomplete');
  const assertCheckoutCurrent = () => attempt.assertAll(expected);
  const captured = localTarget('after-config', attempt);
  let verified: LocalCheckoutVerification;
  try { verified = await verify(captured.target); } finally { assertCheckoutCurrent(); }
  assertLocalVerification(verified, captured);
  return writer.activate(expected, root, { kind: verified.kind, transactionId: attempt.intent.id, assertCheckoutCurrent });
}
