import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { ProtectedCapability } from '../mcp/registration.js';
import { CURRENT_SETUP_POLICY, scopeHashFor, type ProjectBinding, type ProtectedRecord, type Scope } from '../runtime/project-record.js';
import type { ProtectedGenerationPlan } from '../runtime/store.js';
import { renderBlock } from './blocks.js';
import type { PermissionProposalOptions } from './permission-proposal.js';
import type { InstallPlan } from './plan.js';
import { planLocalPermissionProposal, type LocalPermissionProposalInput } from './local-permission-plan.js';

const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const h = (letter: string): string => letter.repeat(64);
const uuid = '12345678-1234-4123-8123-123456789abc';
const base = process.platform === 'win32' ? 'C:\\fixture' : '/fixture';
const root = join(base, 'repo');
const paths = { common: join(root, '.git'), git: join(base, 'git'), reviewer: join(base, 'claude'), node: join(base, 'node'),
  entrypoint: join(base, 'packages', 'cli.js'), registration: join(base, 'registrations', 'project.json') };
const binding: ProjectBinding = { mainRoot: root, gitCommonDir: paths.common, gitCommonIdentity: { dev: '42', ino: '99' }, gitExecutable: paths.git };
const capability: ProtectedCapability = { version: '1.2.3', digest: h('a'),
  reviewers: [{ provider: 'anthropic', id: 'claude', executable: paths.reviewer, model: 'claude-haiku-5-5' }] };
const scope: Scope = { consumerScope: 'codex-local-project', setupPolicy: CURRENT_SETUP_POLICY, nodeExecutable: paths.node };
const generationPlan: ProtectedGenerationPlan = { kind: 'publish', previousGeneration: null, generation: uuid };
const pin = { node: paths.node, entrypoint: paths.entrypoint, registration: paths.registration };
const options: PermissionProposalOptions = { targets: ['agents'], hosts: ['codex-cli'], superpowers: null };
const constitution = renderBlock('Installed constitution.\n');
const configFragment = '# detent:codex-config begin\n' + '[mcp_servers.detent]\n' +
  `command = ${JSON.stringify(paths.node)}\n` +
  `args = [${JSON.stringify(paths.entrypoint)}, "mcp", "--registration", ${JSON.stringify(paths.registration)}]\n` +
  'env = { NODE_OPTIONS = "", NODE_PATH = "" }\n' + 'enabled_tools = ["cross_review"]\n' + 'tool_timeout_sec = 930\n\n' +
  '[mcp_servers.detent.tools.cross_review]\n' + 'approval_mode = "approve"\n' + '# detent:codex-config end\n';

const install: Extract<InstallPlan, { ok: true }> = { ok: true, actions: [
  { kind: 'update', subject: 'block', path: 'AGENTS.md', content: `# foreign\r\n\r\n${constitution}` },
  { kind: 'update', subject: 'gitignore', path: '.gitignore', content: 'tmp/detent\n' },
  { kind: 'unchanged', subject: 'manifest', path: '.detent/manifest.json' },
], notes: [], devCycleLine: { agents: false } };

function input(overrides: Partial<LocalPermissionProposalInput> = {}): LocalPermissionProposalInput {
  return { binding, root, tracked: false, capability, scope, generationPlan, pin, record: null, install,
    before: { 'AGENTS.md': Buffer.from('# old foreign\r\n'), '.gitignore': Buffer.alloc(0),
      '.detent/manifest.json': Buffer.from('{"kept":true}\n'), '.codex/config.toml': Buffer.from('# foreign config\r\nmodel = "kept"\r\n') },
    options, ...overrides };
}

function record(ownedCodexHash: string, currentScope = scope): ProtectedRecord {
  const scopeHash = scopeHashFor(binding, capability, currentScope);
  return { ...binding, schemaVersion: 2, projectId: h('b'), revision: 7, enabled: true, capabilities: [capability],
    worktrees: [{ root, configPath: join(root, '.codex', 'config.toml'), version: capability.version, digest: capability.digest, state: 'active' }],
    scopes: [{ ...capability, ...currentScope, scopeHash, source: 'interactive-user', operatorAssumption: ':workspace' }],
    cleanupPending: [], revokedAt: null, checkoutIntent: null, checkoutCleanup: [], checkoutReceipts: [{
      root, pin: { version: capability.version, digest: capability.digest, generation: uuid, nodeExecutable: paths.node }, scopeHash,
      verifiedRevision: 7, revokedAt: null, transactionId: h('c'),
      ownedBlockHashes: { agents: digest(constitution), claude: null, configIgnore: h('d'), codexConfig: ownedCodexHash },
      approval: { source: 'interactive-user', operatorAssumption: ':workspace' }, verificationKind: 'local-file' }] };
}

describe('local permission proposal assembly', () => {
  test('consolidates delivery and managed ignore bytes into one edit, observes unchanged files, and keeps config final', () => {
    const planned = planLocalPermissionProposal(input());
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.decision).toBe('needs-fresh');
    expect(planned.edits.map(edit => edit.path)).toEqual(['AGENTS.md', '.gitignore', '.codex/config.toml']);
    expect(planned.edits[1]?.after?.toString('utf8')).toBe('tmp/detent\n\n# detent:codex-config-ignore begin\n/.codex/config.toml\n# detent:codex-config-ignore end\n');
    expect(planned.edits.at(-1)?.after?.toString('utf8')).toBe('# foreign config\r\nmodel = "kept"\r\n\n' + configFragment);
    expect(planned.proposalInput.edits).toBe(planned.edits);
    const descriptor = JSON.parse(planned.proposal.bytes.toString('utf8')) as { observed: { path: string; sha256: string | null }[] };
    expect(descriptor.observed).toContainEqual({ path: '.detent/manifest.json', sha256: digest('{"kept":true}\n') });
    expect(new Set(planned.edits.map(edit => edit.path)).size).toBe(planned.edits.length);
    expect(planned.worktree).toEqual({ root, configPath: join(root, '.codex', 'config.toml'), version: '1.2.3', digest: h('a'), state: 'pending' });
  });

  test('reuses only an exact current-policy receipt and preserves the proposal generation decision', () => {
    const current = Buffer.from(configFragment);
    const planned = planLocalPermissionProposal(input({ generationPlan: { kind: 'reuse', previousGeneration: uuid, generation: uuid },
      install: { ...install, actions: install.actions.filter(action => action.path !== 'AGENTS.md') },
      before: { ...input().before, '.codex/config.toml': current }, record: record(digest(configFragment)) }));
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.decision).toBe('reuse');
    expect(planned.generationPlan).toEqual({ kind: 'reuse', previousGeneration: uuid, generation: uuid });
    expect(planned.edits.at(-1)).toMatchObject({ path: '.codex/config.toml', beforeHash: digest(current), after: current });
  });

  test('plans an exact receipt-backed approval restoration but never labels it reuse', () => {
    const revoked = configFragment.replace('approval_mode = "approve"\n', '');
    const active = record(digest(configFragment)); active.enabled = false; active.revokedAt = 8; active.scopes = [];
    active.checkoutReceipts[0] = { ...active.checkoutReceipts[0]!, revokedAt: 8 };
    const planned = planLocalPermissionProposal(input({ before: { ...input().before, '.codex/config.toml': Buffer.from('# kept\r\n' + revoked) },
      record: active, generationPlan: { kind: 'reuse', previousGeneration: uuid, generation: uuid } }));
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.decision).toBe('restoration');
    expect(planned.edits.at(-1)?.after?.toString('utf8')).toBe('# kept\r\n' + configFragment);
  });

  test('keeps a restored active receipt with a historical cutoff reusable', () => {
    const restored = record(digest(configFragment));
    restored.revokedAt = 8;
    restored.revision = 9;
    restored.checkoutReceipts[0] = { ...restored.checkoutReceipts[0]!, verifiedRevision: 9, revokedAt: 8 };
    const planned = planLocalPermissionProposal(input({
      before: { ...input().before, '.codex/config.toml': Buffer.from(configFragment) },
      install: { ...install, actions: install.actions.filter(action => action.path !== 'AGENTS.md') },
      generationPlan: { kind: 'reuse', previousGeneration: uuid, generation: uuid }, record: restored,
    }));
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.decision).toBe('reuse');
  });

  test('does not use a legacy scope as consent for an otherwise exact checkout', () => {
    const legacy: Scope = { ...scope, setupPolicy: 'standard-contract-v2' };
    const planned = planLocalPermissionProposal(input({ before: { ...input().before, '.codex/config.toml': Buffer.from(configFragment) },
      record: record(digest(configFragment), legacy), generationPlan: { kind: 'reuse', previousGeneration: uuid, generation: uuid } }));
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.decision).toBe('needs-fresh');
  });

  test('fails closed with the exact missing supplement for pending state and incomplete observations', () => {
    const pending = record(digest(configFragment));
    pending.checkoutIntent = { ...pending.checkoutReceipts[0]!, startedRevision: 7, previousPin: null, previousReceiptHash: null,
      id: h('e'), steps: [], completed: 0 };
    expect(planLocalPermissionProposal(input({ record: pending }))).toEqual({ ok: false, kind: 'needs-action',
      reason: 'a checkout transaction is already pending', nextSupplement: 'supply an exact replay of the current protected checkout intent' });
    const missing = { ...input().before }; delete missing['.detent/manifest.json'];
    expect(planLocalPermissionProposal(input({ before: missing }))).toEqual({ ok: false, kind: 'needs-action',
      reason: 'checkout baseline is missing for .detent/manifest.json',
      nextSupplement: 'supply the exact current bytes or an explicit null absence for .detent/manifest.json' });
  });
});
