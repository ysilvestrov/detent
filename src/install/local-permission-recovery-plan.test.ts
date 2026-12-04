import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { rebuildPendingPermissionProposal, type PendingPermissionRecoveryInput } from './local-permission-recovery-plan.js';
import { checkoutReceiptHash, type CheckoutReceipt, type ProtectedRecord } from '../runtime/project-record.js';
import { planLocalCodexConfig } from './codex-config.js';
import { sha256 } from '../runtime/contract.js';

describe('pending local permission recovery planning', () => {
  test('fails closed when the saved intent is not covered by exact observations', () => {
    const result = rebuildPendingPermissionProposal({ intent: {} as never, observed: [], delivery: {} as never,
      currentConfig: null, tracked: false, binding: {} as never, capability: {} as never,
      scope: {} as never, pin: {} as never, generationPlan: {} as never, expectedRevision: 1,
      options: { targets: ['agents'], hosts: ['codex-cli'], superpowers: null } });
    expect(result).toMatchObject({ ok: false });
  });

  test('retains an exact current config after-image without inventing a new step', () => {
    const result = rebuildPendingPermissionProposal(checkpoint());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.edits).toHaveLength(1);
  });

  test('retains an interrupted existing receipt after-image with its exact protected history', () => {
    const input = checkpoint();
    const receipt = prior(input);
    receipt.pin = { ...receipt.pin, generation: '23456789-1234-4123-8123-123456789abc' };
    history(input, receipt);
    expect(rebuildPendingPermissionProposal(input).ok).toBe(true);
    input.intent.previousReceiptHash = 'f'.repeat(64);
    expect(rebuildPendingPermissionProposal(input)).toMatchObject({ ok: false, reason: expect.stringContaining('previous receipt') });
  });

  test('reconstructs an interrupted verified upgrade before-image from its previous receipt', () => {
    const input = checkpoint();
    const previousPin = { ...input.pin, entrypoint: resolve('previous', 'cli.js') };
    const previous = planLocalCodexConfig({ mode: 'setup', current: null, pin: previousPin,
      ownedBlockHash: null, tracked: false, history: null });
    if (!('after' in previous) || previous.after === null || previous.ownedBlockHash === null) throw new Error('previous setup failed');
    const next = planLocalCodexConfig({ mode: 'setup', current: previous.after, pin: input.pin,
      ownedBlockHash: previous.ownedBlockHash, tracked: false, history: { verifiedRevision: 1, revokedAt: null } });
    if (!('after' in next) || next.after === null || next.ownedBlockHash === null) throw new Error('upgrade setup failed');
    const receipt = prior(input);
    receipt.pin = { ...receipt.pin, generation: '23456789-1234-4123-8123-123456789abc' };
    receipt.ownedBlockHashes.codexConfig = previous.ownedBlockHash;
    history(input, receipt);
    input.intent.completed = 0;
    input.intent.ownedBlockHashes.codexConfig = next.ownedBlockHash;
    input.intent.steps[0]!.beforeHash = sha256(previous.after);
    input.intent.steps[0]!.afterHash = sha256(next.after);
    Object.assign(input, { currentConfig: previous.after, observed: [{ path: '.codex/config.toml', bytes: previous.after }] });
    expect(rebuildPendingPermissionProposal(input).ok).toBe(true);
    input.intent.previousPin = { ...receipt.pin, nodeExecutable: resolve('different-node.exe') };
    expect(rebuildPendingPermissionProposal(input)).toMatchObject({ ok: false, reason: expect.stringContaining('previous receipt') });
  });

  test.each(['receipt', 'archive'])('reconstructs an exact %s-backed restoration before-image after revoke', (origin) => {
    const input = checkpoint();
    const setup = planLocalCodexConfig({ mode: 'setup', current: null, pin: input.pin, ownedBlockHash: null, tracked: false, history: null });
    if (!('after' in setup) || setup.after === null || setup.ownedBlockHash === null) throw new Error('setup failed');
    const revoked = planLocalCodexConfig({ mode: 'revoke', current: setup.after, pin: input.pin,
      ownedBlockHash: setup.ownedBlockHash, tracked: false, history: { verifiedRevision: 1, revokedAt: null } });
    if (!('after' in revoked) || revoked.after === null) throw new Error('revoke failed');
    const receipt = prior(input);
    receipt.ownedBlockHashes.codexConfig = setup.ownedBlockHash;
    history(input, receipt);
    input.record!.revokedAt = 2;
    if (origin === 'archive') {
      input.record!.checkoutReceipts = [];
      input.intent.previousPin = null;
      input.intent.previousReceiptHash = null;
      input.record!.checkoutCleanup = [{ root: input.intent.root, cutoff: 2, transactionId: 'd'.repeat(64),
        previousReceiptHash: null, pin: input.intent.pin, beforeHash: null, afterHash: sha256(revoked.after),
        ownedBlockHash: setup.ownedBlockHash }];
    }
    input.intent.ownedBlockHashes.codexConfig = setup.ownedBlockHash;
    input.intent.completed = 0;
    input.intent.steps[0]!.beforeHash = sha256(revoked.after);
    input.intent.steps[0]!.afterHash = sha256(setup.after);
    Object.assign(input, { currentConfig: revoked.after, observed: [{ path: '.codex/config.toml', bytes: revoked.after }] });
    expect(rebuildPendingPermissionProposal(input).ok).toBe(true);
  });
});

function checkpoint(): PendingPermissionRecoveryInput {
  const config = Buffer.from('# already written\n');
  const generation = '12345678-1234-4123-8123-123456789abc';
  const root = resolve('repo');
  const nodeExecutable = resolve('node.exe');
  return {
      intent: { root, pin: { version: '1.2.3', digest: 'a'.repeat(64), generation, nodeExecutable },
        previousPin: null, previousReceiptHash: null, generation, completed: 1, steps: [{ subject: 'codexConfig', path: '.codex/config.toml', beforeHash: null, afterHash: sha256(config) }],
        ownedBlockHashes: { agents: null, claude: null, configIgnore: 'b'.repeat(64), codexConfig: 'c'.repeat(64) } } as never,
      observed: [{ path: '.codex/config.toml', bytes: config }, { path: 'AGENTS.md', bytes: Buffer.from('unchanged\n') }],
      delivery: { ok: true, actions: [{ kind: 'unchanged', subject: 'block', path: 'AGENTS.md' }], notes: [], devCycleLine: {} },
      currentConfig: config, tracked: false,
      binding: { mainRoot: root, gitCommonDir: join(root, '.git'), gitCommonIdentity: { dev: '1', ino: '2' }, gitExecutable: resolve('git.exe') },
      capability: { version: '1.2.3', digest: 'a'.repeat(64), reviewers: [{ provider: 'anthropic', id: 'claude', executable: resolve('claude.exe'), model: 'claude-haiku-5-5' }] },
      scope: { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable },
      pin: { node: nodeExecutable, entrypoint: resolve('pkg', 'cli.js'), registration: resolve('reg.json') },
      generationPlan: { kind: 'reuse', previousGeneration: generation, generation }, expectedRevision: 1,
      options: { targets: ['agents'], hosts: ['codex-cli'], superpowers: null },
    };
}

function prior(input: PendingPermissionRecoveryInput): CheckoutReceipt {
  return { root: input.intent.root, pin: { ...input.intent.pin }, scopeHash: 'scope', verifiedRevision: 1,
    revokedAt: null, transactionId: 'd'.repeat(64), ownedBlockHashes: { ...input.intent.ownedBlockHashes }, approval: null };
}

function history(input: PendingPermissionRecoveryInput, receipt: CheckoutReceipt): void {
  input.intent.previousPin = receipt.pin;
  input.intent.previousReceiptHash = checkoutReceiptHash(receipt);
  (input as { record?: ProtectedRecord }).record = { revision: input.expectedRevision, checkoutIntent: input.intent,
    checkoutReceipts: [receipt], checkoutCleanup: [], cleanupPending: [], revokedAt: null } as unknown as ProtectedRecord;
}
